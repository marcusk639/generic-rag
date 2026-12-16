import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createDb, type Db } from "./client.js";
import {
  isDocumentServable,
  quarantineUnservableDocuments,
} from "./label-enforcement.js";
import {
  appendPolicyVersion,
  createLabel,
  getCurrentPolicy,
  listLabels,
  retireLabel,
  updateLabel,
} from "./labels.js";
import { applyMigrations } from "./migrate.js";
import { upsertDocument } from "./document-upsert.js";
import { createSource } from "./queries.js";

/**
 * DB-backed: unique expression indexes, the policy table lock and the
 * servable-document predicate are Postgres behaviour. Skipped without
 * TEST_DATABASE_URL. Runs in a database of its own (created and dropped here)
 * because the label policy is global state.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

maybe("sensitivity labels (live Postgres)", () => {
  const dbName = `labels_live_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new globalThis.URL(URL!);
    url.pathname = `/${dbName}`;
    await applyMigrations(url.toString());
    ({ db, close } = createDb(url.toString()));
  });

  afterAll(async () => {
    await close?.();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const label = async (name: string, rank: number, externalId?: string) => {
    const r = await createLabel(db, {
      name,
      rank,
      externalId: externalId ?? null,
      exposeSourceUrl: false,
      description: null,
      createdBy: "tester",
    });
    if (r.status !== "ok") throw new Error(`label ${name}: ${r.status}`);
    return r.label;
  };

  it("an empty database migrates to an empty catalogue and no policy", async () => {
    expect(await listLabels(db, { includeRetired: true })).toEqual([]);
    expect(await getCurrentPolicy(db)).toBeNull();
  });

  it("names and external ids are unique case-insensitively", async () => {
    await label("Open", 0, "AAAA-1");
    expect(
      await createLabel(db, {
        name: " open ",
        rank: 1,
        externalId: null,
        exposeSourceUrl: false,
        description: null,
        createdBy: "t",
      }),
    ).toEqual({ status: "conflict", field: "name" });
    expect(
      await createLabel(db, {
        name: "Other",
        rank: 1,
        externalId: "aaaa-1",
        exposeSourceUrl: false,
        description: null,
        createdBy: "t",
      }),
    ).toEqual({ status: "conflict", field: "externalId" });
  });

  it("a retired label is frozen and cannot be retired twice", async () => {
    const old = await label("Old", 5);
    const retired = await retireLabel(db, old.id, "tester");
    expect(retired).toMatchObject({ status: "ok" });
    expect(await retireLabel(db, old.id, "tester")).toEqual({
      status: "already_retired",
    });
    expect(await updateLabel(db, old.id, { rank: 6 }, "tester")).toEqual({
      status: "retired",
    });
    expect((await listLabels(db)).map((l) => l.name)).not.toContain("Old");
  });

  it("policy versions are append-only, numbered, and refuse a stale writer", async () => {
    const [open] = await listLabels(db);
    const v1 = await appendPolicyVersion(db, {
      allowedLabelIds: [open!.id],
      identifierEscalationLabelId: null,
      termEscalationLabelId: null,
      actor: "tester",
      reason: "first",
      expectedVersion: 0,
    });
    expect(v1).toMatchObject({ status: "ok", previous: null });
    expect(
      await appendPolicyVersion(db, {
        allowedLabelIds: [],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        actor: "tester",
        reason: "stale",
        expectedVersion: 0,
      }),
    ).toEqual({ status: "stale", currentVersion: 1 });
    expect((await getCurrentPolicy(db))?.allowedLabelIds).toEqual([open!.id]);
  });

  describe("servable documents", () => {
    let sourceId: string;
    let internalId: string;
    let openId: string;
    let secretId: string;

    const doc = async (
      externalId: string,
      labelId: string | null,
      gate: string[],
    ) => {
      const { id } = await upsertDocument(
        db,
        {
          sourceId,
          externalId,
          title: externalId,
          mimeType: "text/plain",
          contentHash: externalId,
          metadata: {},
          markdown: "x",
          labelId,
          gateLabelIds: gate,
        },
        { neverAllowLabels: [] },
      );
      return id;
    };

    beforeAll(async () => {
      sourceId = (
        await createSource(db, { kind: "custom", name: "s", config: {} })
      ).id;
      openId = (await listLabels(db)).find((l) => l.name === "Open")!.id;
      internalId = (await label("Internal", 10)).id;
      secretId = (await label("Secret", 40)).id;
      await appendPolicyVersion(db, {
        allowedLabelIds: [openId, internalId, secretId],
        identifierEscalationLabelId: secretId,
        termEscalationLabelId: internalId,
        actor: "tester",
        reason: "allow three",
      });
    });

    it("serves a document only while its label and every gate label are allowed", async () => {
      const plain = await doc("plain", openId, [openId]);
      const escalated = await doc("escalated", secretId, [openId, secretId]);
      const unlabelled = await doc("unlabelled", null, []);
      expect(await isDocumentServable(db, plain, [])).toBe(true);
      expect(await isDocumentServable(db, escalated, [])).toBe(true);
      expect(await isDocumentServable(db, unlabelled, [])).toBe(false);
      // The ceiling applies at query time even though the policy allows it.
      expect(await isDocumentServable(db, escalated, ["SECRET"])).toBe(false);
      // Dropping the STARTING label withdraws the escalated document too.
      await appendPolicyVersion(db, {
        allowedLabelIds: [internalId, secretId],
        identifierEscalationLabelId: secretId,
        termEscalationLabelId: internalId,
        actor: "tester",
        reason: "drop open",
      });
      expect(await isDocumentServable(db, plain, [])).toBe(false);
      expect(await isDocumentServable(db, escalated, [])).toBe(false);
    });

    it("the sweep quarantines unservable documents once, and loosening does not resurrect them", async () => {
      const kept = await doc("kept", internalId, [internalId]);
      const first = await quarantineUnservableDocuments(db, [], "tightened");
      // "unlabelled" was already written quarantined (write-time check), so
      // the sweep has nothing to add for it.
      expect(first.map((d) => d.externalId).sort()).toEqual([
        "escalated",
        "plain",
      ]);
      expect(await quarantineUnservableDocuments(db, [], "again")).toEqual([]);
      // Each quarantine has its audit row, written in the same statement.
      const audit = await db.execute<{
        external_id: string;
        doc_class: string;
      }>(
        sql`SELECT external_id, doc_class FROM ingest_log
            WHERE action = 'quarantined' AND rejection_reason = 'tightened'
            ORDER BY external_id`,
      );
      expect(audit.rows).toEqual([
        { external_id: "escalated", doc_class: "Secret" },
        { external_id: "plain", doc_class: "Open" },
      ]);
      await appendPolicyVersion(db, {
        allowedLabelIds: [openId, internalId, secretId],
        identifierEscalationLabelId: secretId,
        termEscalationLabelId: internalId,
        actor: "tester",
        reason: "loosen",
      });
      const plain = first.find((d) => d.externalId === "plain")!.id;
      expect(await isDocumentServable(db, plain, [])).toBe(false);
      expect(await isDocumentServable(db, kept, [])).toBe(true);
      // A successful re-ingest clears the quarantine.
      await doc("plain", openId, [openId]);
      expect(await isDocumentServable(db, plain, [])).toBe(true);
      const row = await db.execute<{ q: string | null }>(
        sql`SELECT quarantined_at AS q FROM documents WHERE id = ${plain}`,
      );
      expect(row.rows[0]?.q).toBeNull();
    });

    it("a write under a policy that no longer serves the labels is quarantined, and a loosening does not resurrect it", async () => {
      await appendPolicyVersion(db, {
        allowedLabelIds: [openId],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        actor: "tester",
        reason: "only open",
      });
      // The gate decided against an older policy; the write sees the new one.
      const { quarantined } = await upsertDocument(
        db,
        {
          sourceId,
          externalId: "late",
          title: "late",
          mimeType: "text/plain",
          contentHash: "late",
          metadata: {},
          markdown: "x",
          labelId: internalId,
          gateLabelIds: [internalId],
        },
        { neverAllowLabels: [] },
      );
      expect(quarantined).toBe(true);
      await appendPolicyVersion(db, {
        allowedLabelIds: [openId, internalId],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        actor: "tester",
        reason: "loosen again",
      });
      const late = await db.execute<{ id: string; q: string | null }>(
        sql`SELECT id, quarantine_reason AS q FROM documents WHERE external_id = 'late'`,
      );
      expect(late.rows[0]?.q).toContain("write time");
      expect(await isDocumentServable(db, late.rows[0]!.id, [])).toBe(false);
    });

    it("the write-time check applies LABELS_NEVER_ALLOW too, matched with the shared normalization", async () => {
      const { quarantined } = await upsertDocument(
        db,
        {
          sourceId,
          externalId: "ceiling",
          title: "ceiling",
          mimeType: "text/plain",
          contentHash: "ceiling",
          metadata: {},
          markdown: "x",
          labelId: openId,
          gateLabelIds: [openId],
        },
        { neverAllowLabels: ["ＯＰＥＮ"] },
      );
      expect(quarantined).toBe(true);
    });
  });
});
