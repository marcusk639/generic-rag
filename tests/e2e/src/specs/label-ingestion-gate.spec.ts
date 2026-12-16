import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pino from "pino";
import { CompositeChunker, HttpParserClient } from "@rag/rag";
import {
  appendPolicyVersion,
  createIngestionJob,
  createLabel,
  type Db,
} from "@rag/db";
import { FakeConnector, FakeEmbedder, plainTextDoc } from "@rag/test-fixtures";
import { handleSyncSource } from "@rag/worker";
import { loadPack } from "@rag/core";
import {
  createCustomSource,
  ensureTestLabel,
  openTestDb,
  truncateAll,
} from "../helpers/db.js";
import { env, TEST_SCANNER_PACK_DIR } from "../env.js";
import { runOneIngestion } from "../helpers/ingestion.js";

/**
 * End-to-end sensitivity-label gate against a real database: the catalogue
 * and policy rows, the source's label columns, the pipeline and the audit
 * table. The pure decision table is pinned in
 * packages/ingestion/src/classify-document.test.ts; this proves the wiring.
 */
describe("E2E: sensitivity-label ingestion gate", () => {
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(() => {
    ({ db, close } = openTestDb());
  });

  afterAll(async () => {
    await close();
  });

  beforeEach(async () => {
    await truncateAll(db);
  });

  async function label(name: string, rank: number): Promise<string> {
    const r = await createLabel(db, {
      name,
      rank,
      externalId: null,
      exposeSourceUrl: false,
      description: null,
      createdBy: "e2e-admin",
    });
    if (r.status !== "ok") throw new Error(`label ${name}`);
    return r.label.id;
  }

  async function counts() {
    const r = await db.execute<{ docs: string; chunks: string }>(
      sql`SELECT (SELECT COUNT(*) FROM documents)::text AS docs,
                 (SELECT COUNT(*) FROM chunks)::text AS chunks`,
    );
    return {
      docs: Number(r.rows[0]?.docs),
      chunks: Number(r.rows[0]?.chunks),
    };
  }

  async function ingestLog(sourceId: string) {
    return (
      await db.execute<{
        action: string;
        doc_class: string;
        label_id: string | null;
        rejection_reason: string | null;
      }>(
        sql`SELECT action, doc_class, label_id, rejection_reason
            FROM ingest_log WHERE source_id = ${sourceId} ORDER BY created_at`,
      )
    ).rows;
  }

  const doc = (text: string, externalId = "doc-1") =>
    new FakeConnector([plainTextDoc({ externalId, title: externalId, text })]);

  it("the REAL worker handler refuses a source whose label the policy does not allow", async () => {
    await ensureTestLabel(db);
    const restricted = await label("Restricted", 30);
    const sourceId = await createCustomSource(
      db,
      "restricted-source",
      {},
      {
        labelId: restricted,
      },
    );
    const ingestionJob = await createIngestionJob(db, {
      sourceId,
      mode: "full",
    });
    const deps = {
      config: { worker: { concurrency: 2 }, labels: { neverAllow: [] } },
      logger: pino({ level: "silent" }),
      db,
      parser: new HttpParserClient(env.parserUrl, 60_000, env.parserSecret),
      chunker: new CompositeChunker({
        markdown: { chunkSize: 800, chunkOverlap: 120 },
        table: { chunkSize: 800, rowOverlap: 2 },
      }),
      embedder: new FakeEmbedder(),
      queue: {},
      objectStore: null,
      makeConnector: () => doc("This document should be refused."),
      close: async () => undefined,
      pack: loadPack(TEST_SCANNER_PACK_DIR),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    const fakeJob = {
      id: "job-1",
      retryCount: 0,
      retryLimit: 0,
      data: { sourceId, ingestionId: ingestionJob.id, mode: "full" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    await handleSyncSource(fakeJob, deps);

    expect(await counts()).toEqual({ docs: 0, chunks: 0 });
    expect(await ingestLog(sourceId)).toEqual([
      {
        action: "blocked",
        doc_class: "Restricted",
        label_id: restricted,
        rejection_reason: expect.stringContaining("(not-allowed)"),
      },
    ]);
  });

  it("a fresh database with labels but no policy indexes nothing", async () => {
    const open = await label("Open", 0);
    const sourceId = await createCustomSource(
      db,
      "no-policy",
      {},
      {
        labelId: open,
      },
    );
    const result = await runOneIngestion(db, sourceId, doc("Plain text."));
    expect(result).toMatchObject({ chunksCreated: 0, documentsQuarantined: 1 });
    expect(await counts()).toEqual({ docs: 0, chunks: 0 });
    expect((await ingestLog(sourceId))[0]?.rejection_reason).toContain(
      "(no-policy)",
    );
  });

  it("an unlabelled source indexes nothing", async () => {
    await ensureTestLabel(db);
    const sourceId = await createCustomSource(
      db,
      "unlabelled",
      {},
      {
        labelId: null,
      },
    );
    await runOneIngestion(db, sourceId, doc("Plain text."));
    expect(await counts()).toEqual({ docs: 0, chunks: 0 });
    expect(await ingestLog(sourceId)).toEqual([
      expect.objectContaining({
        action: "blocked",
        doc_class: "unlabelled",
        label_id: null,
      }),
    ]);
  });

  it("LABELS_NEVER_ALLOW refuses a label the stored policy allows", async () => {
    const sourceId = await createCustomSource(db, "ceiling");
    await runOneIngestion(db, sourceId, doc("Plain text."), {
      neverAllowLabels: ["E2E-OPEN"],
    });
    expect(await counts()).toEqual({ docs: 0, chunks: 0 });
    expect((await ingestLog(sourceId))[0]?.rejection_reason).toContain(
      "(never-allow)",
    );
  });

  it("an allowed document is indexed with its label recorded on the row and in the audit log", async () => {
    const open = await ensureTestLabel(db);
    const sourceId = await createCustomSource(db, "allowed");
    const result = await runOneIngestion(db, sourceId, doc("Plain text."));
    expect(result.chunksCreated).toBeGreaterThan(0);
    const row = (
      await db.execute<{ label_id: string; gate_label_ids: string[] }>(
        sql`SELECT label_id, gate_label_ids FROM documents`,
      )
    ).rows[0];
    expect(row?.label_id).toBe(open);
    expect(row?.gate_label_ids).toEqual([open]);
    expect(await ingestLog(sourceId)).toEqual([
      expect.objectContaining({
        action: "ingested",
        doc_class: "e2e-open",
        label_id: open,
      }),
    ]);
  });

  describe("detector escalation", () => {
    const SSN_DOC = "Employee record. SSN 123-45-6789. Nothing else.";

    it("an identifier hit with no escalation label configured is refused", async () => {
      // ensureTestLabel's default policy configures no escalation labels.
      const sourceId = await createCustomSource(db, "no-escalation");
      await runOneIngestion(db, sourceId, doc(SSN_DOC));
      expect(await counts()).toEqual({ docs: 0, chunks: 0 });
      expect((await ingestLog(sourceId))[0]?.rejection_reason).toContain(
        "(no-identifier-escalation-label)",
      );
    });

    it("an identifier hit escalating to a refused label is refused and audited under that label", async () => {
      const open = await ensureTestLabel(db);
      const secret = await label("Secret", 40);
      await appendPolicyVersion(db, {
        allowedLabelIds: [open],
        identifierEscalationLabelId: secret,
        termEscalationLabelId: secret,
        actor: "e2e-admin",
        reason: "identifiers are secret",
      });
      const sourceId = await createCustomSource(db, "escalate-refused");
      await runOneIngestion(db, sourceId, doc(SSN_DOC));
      expect(await counts()).toEqual({ docs: 0, chunks: 0 });
      expect(await ingestLog(sourceId)).toEqual([
        expect.objectContaining({
          action: "blocked",
          doc_class: "Secret",
          label_id: secret,
          rejection_reason: expect.stringContaining("identifier-found"),
        }),
      ]);
    });

    it("an identifier hit escalating to an allowed label is indexed under the escalated label", async () => {
      const open = await ensureTestLabel(db);
      const secret = await label("Secret", 40);
      await appendPolicyVersion(db, {
        allowedLabelIds: [open, secret],
        identifierEscalationLabelId: secret,
        termEscalationLabelId: secret,
        actor: "e2e-admin",
        reason: "identifiers allowed under Secret",
      });
      const sourceId = await createCustomSource(db, "escalate-allowed");
      await runOneIngestion(db, sourceId, doc(SSN_DOC));
      const row = (
        await db.execute<{ label_id: string; gate_label_ids: string[] }>(
          sql`SELECT label_id, gate_label_ids FROM documents`,
        )
      ).rows[0];
      expect(row?.label_id).toBe(secret);
      expect([...(row?.gate_label_ids ?? [])].sort()).toEqual(
        [open, secret].sort(),
      );
    });
  });
});
