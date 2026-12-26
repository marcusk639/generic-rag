import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pg from "pg";
import type { AclReading } from "@rag/core";
import { createDb, type Db } from "./client.js";
import {
  listAclRefreshBatch,
  listPermissionEnforcingSourceIds,
  refreshDocumentAcl,
  replaceDocumentAcl,
  setSourcePermissionEnforcement,
} from "./document-acl.js";
import { aclReadMarker, upsertDocument } from "./document-upsert.js";
import { applyMigrations } from "./migrate.js";
import { createSource, updateSourceCursor } from "./queries.js";

/**
 * DB-backed: the acl_mode enum, the entry table, the FK cascade and the
 * single-transaction upsert are Postgres behaviour. Skipped without
 * TEST_DATABASE_URL. Runs in a database of its own (created and dropped here)
 * because one test installs a trigger.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const U1 = "user:11111111-1111-1111-1111-111111111111";
const U2 = "user:22222222-2222-2222-2222-222222222222";
const G1 = "group:33333333-3333-3333-3333-333333333333";
const T1 = "tenant:44444444-4444-4444-4444-444444444444";
const POISON = "user:99999999-9999-9999-9999-999999999999";

maybe("document ACL storage (live Postgres)", () => {
  const dbName = `doc_acl_live_${randomUUID().slice(0, 8)}`;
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

  const source = async (enforcePermissions?: boolean) =>
    (
      await createSource(db, {
        kind: "sharepoint",
        name: `s-${randomUUID().slice(0, 6)}`,
        config: enforcePermissions === undefined ? {} : { enforcePermissions },
      })
    ).id;

  const upsert = (
    sourceId: string,
    externalId: string,
    extra: {
      acl?: AclReading;
      title?: string;
      aclReadStartedAt?: string;
    } = {},
  ) =>
    upsertDocument(
      db,
      {
        sourceId,
        externalId,
        title: extra.title ?? externalId,
        mimeType: "text/plain",
        contentHash: externalId,
        metadata: {},
        markdown: "x",
        ...(extra.acl ? { acl: extra.acl } : {}),
        ...(extra.aclReadStartedAt
          ? { aclReadStartedAt: extra.aclReadStartedAt }
          : {}),
      },
      { neverAllowLabels: [] },
    );

  const state = async (documentId: string) => {
    const doc = await db.execute<{
      acl_mode: string;
      synced: boolean;
      title: string;
    }>(
      sql`SELECT acl_mode, acl_synced_at IS NOT NULL AS synced, title
          FROM documents WHERE id = ${documentId}`,
    );
    const entries = await db.execute<{ principal: string }>(
      sql`SELECT principal FROM document_acl_entries
          WHERE document_id = ${documentId} ORDER BY principal`,
    );
    const row = doc.rows[0];
    if (!row) throw new Error("document missing");
    return {
      mode: row.acl_mode,
      synced: row.synced,
      title: row.title,
      principals: entries.rows.map((r) => r.principal),
    };
  };

  const revision = async (documentId: string): Promise<number> => {
    const r = await db.execute<{ r: string }>(
      sql`SELECT acl_revision AS r FROM documents WHERE id = ${documentId}`,
    );
    return Number(r.rows[0]!.r);
  };

  const resolved = (...principals: string[]): AclReading => ({
    kind: "resolved",
    principals,
  });

  it("a new document defaults to source mode with no entries", async () => {
    const { id } = await upsert(await source(), "plain");
    expect(await state(id)).toMatchObject({
      mode: "source",
      synced: false,
      principals: [],
    });
  });

  it("replaceDocumentAcl(resolved) sets mode document, replaces entries, stamps acl_synced_at", async () => {
    const { id } = await upsert(await source(), "r1");
    await db.transaction((tx) => replaceDocumentAcl(tx, id, resolved(U1, G1)));
    expect(await state(id)).toEqual({
      mode: "document",
      synced: true,
      title: "r1",
      principals: [G1, U1].sort(),
    });
    // A second reading replaces, never merges; duplicates collapse.
    await replaceDocumentAcl(db, id, resolved(U2, T1, U2));
    expect((await state(id)).principals).toEqual([T1, U2].sort());
  });

  it("replaceDocumentAcl(unreadable) leaves document mode with zero entries", async () => {
    const { id } = await upsert(await source(), "u1");
    await replaceDocumentAcl(db, id, resolved(U1));
    await replaceDocumentAcl(db, id, {
      kind: "unreadable",
      reason: "permissions_http_403",
    });
    expect(await state(id)).toMatchObject({
      mode: "document",
      synced: false,
      principals: [],
    });
  });

  it("replaceDocumentAcl stores zero entries when any principal is malformed", async () => {
    const { id } = await upsert(await source(), "bad");
    await replaceDocumentAcl(db, id, resolved(U1, "alice@contoso.com"));
    expect(await state(id)).toMatchObject({
      mode: "document",
      principals: [],
    });
    await replaceDocumentAcl(db, id, resolved(U1.toUpperCase()));
    expect((await state(id)).principals).toEqual([]);
  });

  it("replaceDocumentAcl refuses a document that does not exist", async () => {
    await expect(
      replaceDocumentAcl(db, randomUUID(), resolved(U1)),
    ).rejects.toThrow(/not found/);
  });

  it("setSourcePermissionEnforcement(true) hides every existing document of the source and nulls sources.cursor", async () => {
    const s = await source();
    const other = await source();
    const a = (await upsert(s, "a")).id;
    const b = (await upsert(s, "b")).id;
    const untouched = (await upsert(other, "c")).id;
    await updateSourceCursor(db, s, "delta-token");

    await setSourcePermissionEnforcement(db, s, true);

    for (const id of [a, b]) {
      expect(await state(id)).toMatchObject({
        mode: "document",
        principals: [],
      });
    }
    expect((await state(untouched)).mode).toBe("source");
    const src = await db.execute<{ cursor: string | null; enforced: unknown }>(
      sql`SELECT cursor, config->'enforcePermissions' AS enforced
          FROM sources WHERE id = ${s}`,
    );
    expect(src.rows[0]).toEqual({ cursor: null, enforced: true });
  });

  it("setSourcePermissionEnforcement(false) returns them to source mode and deletes entries", async () => {
    const s = await source(true);
    const a = (await upsert(s, "a", { acl: resolved(U1, G1) })).id;
    expect((await state(a)).principals).toHaveLength(2);

    await setSourcePermissionEnforcement(db, s, false);

    expect(await state(a)).toMatchObject({
      mode: "source",
      synced: false,
      principals: [],
    });
    const src = await db.execute<{ enforced: unknown }>(
      sql`SELECT config->'enforcePermissions' AS enforced FROM sources WHERE id = ${s}`,
    );
    expect(src.rows[0]?.enforced).toBe(false);
  });

  it("setSourcePermissionEnforcement refuses an unknown source", async () => {
    await expect(
      setSourcePermissionEnforcement(db, randomUUID(), true),
    ).rejects.toThrow(/not found/);
  });

  it("upsertDocument with acl replaces entries in the same transaction as the row", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "tx", { acl: resolved(U1) });
    expect(await state(id)).toMatchObject({
      mode: "document",
      title: "tx",
      principals: [U1],
    });

    // A failing ACL write must roll the row write back with it.
    await db.execute(
      sql.raw(`
      CREATE FUNCTION reject_poison() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.principal = '${POISON}' THEN RAISE EXCEPTION 'poison'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_poison BEFORE INSERT ON document_acl_entries
        FOR EACH ROW EXECUTE FUNCTION reject_poison();
    `),
    );
    try {
      await expect(
        upsert(s, "tx", { acl: resolved(POISON), title: "changed" }),
      ).rejects.toThrow();
    } finally {
      await db.execute(
        sql.raw(`DROP TRIGGER reject_poison ON document_acl_entries;
                 DROP FUNCTION reject_poison();`),
      );
    }
    expect(await state(id)).toMatchObject({ title: "tx", principals: [U1] });
  });

  it("upsertDocument without acl leaves acl_mode untouched", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "keep", { acl: resolved(U1) });
    await upsert(s, "keep", { title: "edited" });
    expect(await state(id)).toMatchObject({
      mode: "document",
      title: "edited",
      principals: [U1],
    });

    const plain = await source();
    const p = (await upsert(plain, "keep")).id;
    await upsert(plain, "keep", { title: "edited" });
    expect((await state(p)).mode).toBe("source");
  });

  it("a new document of an enforced source written without acl is hidden", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "noacl");
    expect(await state(id)).toMatchObject({
      mode: "document",
      principals: [],
    });
  });

  it("upsertDocument ignores acl on a source without enforcement", async () => {
    const s = await source(false);
    const { id } = await upsert(s, "ignored", { acl: resolved(U1) });
    expect(await state(id)).toMatchObject({ mode: "source", principals: [] });
  });

  it("listAclRefreshBatch pages document-mode documents of one source by id", async () => {
    const s = await source(true);
    const plain = await source();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await upsert(s, `p${i}`, { acl: resolved(U1) })).id);
    }
    await upsert(plain, "other");
    // Disabled-then-source-mode rows are never returned.
    const s2 = await source();
    await upsert(s2, "source-mode");

    const first = await listAclRefreshBatch(db, s, null, 2);
    const second = await listAclRefreshBatch(db, s, first.at(-1)!.id, 2);
    const third = await listAclRefreshBatch(db, s, second.at(-1)!.id, 2);
    const last = await listAclRefreshBatch(db, s, third.at(-1)!.id, 2);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(third).toHaveLength(1);
    expect(last).toEqual([]);
    const all = [...first, ...second, ...third];
    expect(all.map((d) => d.id)).toEqual([...ids].sort());
    expect(new Set(all.map((d) => d.externalId))).toEqual(
      new Set(["p0", "p1", "p2", "p3", "p4"]),
    );
    expect(await listAclRefreshBatch(db, s2, null, 10)).toEqual([]);
    await expect(listAclRefreshBatch(db, s, null, 0)).rejects.toThrow(/limit/);
  });

  it("listPermissionEnforcingSourceIds lists only sources with enforcePermissions true", async () => {
    const on = await source(true);
    const off = await source(false);
    const unset = await source();
    const toggled = await source();
    await setSourcePermissionEnforcement(db, toggled, true);
    const ids = await listPermissionEnforcingSourceIds(db);
    expect(ids).toEqual(expect.arrayContaining([on, toggled]));
    expect(ids).not.toContain(off);
    expect(ids).not.toContain(unset);
    await setSourcePermissionEnforcement(db, toggled, false);
    expect(await listPermissionEnforcingSourceIds(db)).not.toContain(toggled);
  });

  it("refreshDocumentAcl replaces the entries while the source enforces", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "refresh-1", { acl: resolved(U1) });
    expect(
      await refreshDocumentAcl(db, s, id, resolved(U2, G1), await revision(id)),
    ).toBe("written");
    expect(await state(id)).toMatchObject({
      mode: "document",
      synced: true,
      principals: [G1, U2].sort(),
    });
  });

  it("refreshDocumentAcl(unreadable) hides the document: zero entries, never the old grant", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "refresh-2", { acl: resolved(U1) });
    expect(
      await refreshDocumentAcl(
        db,
        s,
        id,
        { kind: "unreadable", reason: "error" },
        await revision(id),
      ),
    ).toBe("written");
    expect(await state(id)).toMatchObject({
      mode: "document",
      synced: false,
      principals: [],
    });
  });

  it("refreshDocumentAcl writes nothing once enforcement is off (no document stranded hidden)", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "refresh-3", { acl: resolved(U1) });
    await setSourcePermissionEnforcement(db, s, false);
    expect(await refreshDocumentAcl(db, s, id, resolved(U2), 0)).toBe(
      "notEnforcing",
    );
    expect(await state(id)).toMatchObject({ mode: "source", principals: [] });
  });

  it("refreshDocumentAcl reports a deleted or foreign document as gone, not a throw", async () => {
    const s = await source(true);
    const other = await source(true);
    const { id: foreign } = await upsert(other, "refresh-4", {
      acl: resolved(U1),
    });
    expect(await refreshDocumentAcl(db, s, randomUUID(), resolved(U1), 0)).toBe(
      "documentGone",
    );
    expect(await refreshDocumentAcl(db, s, foreign, resolved(U2), 0)).toBe(
      "documentGone",
    );
    expect(await state(foreign)).toMatchObject({ principals: [U1] });
    expect(
      await refreshDocumentAcl(db, randomUUID(), foreign, resolved(U2), 0),
    ).toBe("notEnforcing");
  });

  it("refreshDocumentAcl drops a stale Graph reading that a newer sync overtook (a revoked grant stays revoked)", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "refresh-stale", {
      acl: resolved(U1, U2),
    });
    // The refresh lists the document and starts its (slow) Graph read...
    const [listed] = await listAclRefreshBatch(db, s, null, 10);
    const readBefore = resolved(U1, U2);
    // ...meanwhile a sync sees U2's grant revoked and writes the new list.
    await upsert(s, "refresh-stale", { acl: resolved(U1), title: "edited" });
    expect(await state(id)).toMatchObject({ principals: [U1] });
    // The old reading returns and must not restore U2.
    expect(
      await refreshDocumentAcl(db, s, id, readBefore, listed!.aclRevision),
    ).toBe("stale");
    expect(await state(id)).toMatchObject({ principals: [U1] });
    // A fresh listing carries the new revision and writes.
    const [again] = await listAclRefreshBatch(db, s, null, 10);
    expect(
      await refreshDocumentAcl(db, s, id, resolved(U1, G1), again!.aclRevision),
    ).toBe("written");
  });

  it("an upsert whose permissions were read before a newer refresh keeps the refreshed list but still writes the content", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "reverse-race", {
      acl: resolved(U1, U2),
      title: "old",
    });
    // The sync begins: it will read permissions, then spend time on bytes...
    const startedAt = await aclReadMarker(db);
    const staleReading = resolved(U1, U2);
    // ...meanwhile the scheduled refresh sees U2 revoked and writes.
    const [listed] = await listAclRefreshBatch(db, s, null, 10);
    expect(
      await refreshDocumentAcl(db, s, id, resolved(U1), listed!.aclRevision),
    ).toBe("written");
    // The sync's older reading must not restore U2; its content still lands.
    const result = await upsert(s, "reverse-race", {
      acl: staleReading,
      title: "new",
      aclReadStartedAt: startedAt,
    });
    expect(result.aclSkipped).toBe(true);
    expect(await state(id)).toMatchObject({ principals: [U1], title: "new" });
  });

  it("an upsert whose permissions were read after the last ACL write still writes them", async () => {
    const s = await source(true);
    const { id } = await upsert(s, "reverse-ok", { acl: resolved(U1) });
    const startedAt = await aclReadMarker(db);
    const result = await upsert(s, "reverse-ok", {
      acl: resolved(U1, U2),
      aclReadStartedAt: startedAt,
    });
    expect(result.aclSkipped).toBe(false);
    expect(await state(id)).toMatchObject({ principals: [U1, U2].sort() });
  });

  it("a brand-new document always gets its permissions", async () => {
    const s = await source(true);
    const startedAt = await aclReadMarker(db);
    const { id, aclSkipped } = await upsert(s, "reverse-new", {
      acl: resolved(U2),
      aclReadStartedAt: startedAt,
    });
    expect(aclSkipped).toBe(false);
    expect(await state(id)).toMatchObject({ principals: [U2] });
  });

  it("has the partial index that serves listAclRefreshBatch", async () => {
    const r = await db.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'documents_acl_refresh_idx'`,
    );
    expect(r.rows[0]?.indexdef).toMatch(
      /\(source_id, id\) WHERE \(acl_mode = 'document'/,
    );
  });
});
