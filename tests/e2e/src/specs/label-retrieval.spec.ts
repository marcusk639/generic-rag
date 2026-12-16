import { sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ADMIN_SCOPE,
  NotFoundError,
  sanitizeRetrievalResults,
} from "@rag/core";
import {
  appendPolicyVersion,
  createLabel,
  retireLabel,
  updateLabel,
  type Db,
} from "@rag/db";
import { createDbLabelGate, sweepUnservableDocuments } from "@rag/ingestion";
import { Retriever } from "@rag/rag";
import { getDocumentById, type ServiceDeps } from "@rag/services";
import { FakeConnector, FakeEmbedder, plainTextDoc } from "@rag/test-fixtures";
import { createCustomSource, openTestDb, truncateAll } from "../helpers/db.js";
import { runOneIngestion } from "../helpers/ingestion.js";

/**
 * Query-time label enforcement against a real database: search and direct
 * document reads serve only what the CURRENT policy allows, a tightening
 * applies to the very next query, the sweep makes it durable, and a loosening
 * does not resurrect a quarantined document until a sync re-ingests it.
 */
describe("E2E: sensitivity labels at query time", () => {
  let db: Db;
  let close: () => Promise<void>;
  let open: string;
  let internal: string;
  let openSource: string;
  let internalSource: string;

  const URL = (id: string) => `https://example.test/docs/${id}`;
  const QUERY = "quarterly harbour lighthouse maintenance schedule";

  beforeAll(() => {
    ({ db, close } = openTestDb());
  });

  afterAll(async () => {
    await close();
  });

  async function label(name: string, rank: number, exposeSourceUrl: boolean) {
    const r = await createLabel(db, {
      name,
      rank,
      externalId: null,
      exposeSourceUrl,
      description: null,
      createdBy: "e2e-admin",
    });
    if (r.status !== "ok") throw new Error(`label ${name}`);
    return r.label.id;
  }

  async function allow(ids: string[], reason: string) {
    const r = await appendPolicyVersion(db, {
      allowedLabelIds: ids,
      identifierEscalationLabelId: null,
      termEscalationLabelId: null,
      actor: "e2e-admin",
      reason,
    });
    if (r.status !== "ok") throw new Error("policy");
  }

  function docs(prefix: string) {
    return new FakeConnector([
      plainTextDoc({
        externalId: `${prefix}-1`,
        title: `${prefix} lighthouse schedule`,
        text: `The ${QUERY} for ${prefix} staff.`,
        metadata: { url: URL(`${prefix}-1`) },
      }),
    ]);
  }

  async function ingestAll() {
    await runOneIngestion(db, openSource, docs("open"));
    await runOneIngestion(db, internalSource, docs("internal"));
  }

  function retriever(neverAllowLabels: string[] = []) {
    return new Retriever(db, new FakeEmbedder(), {
      topK: 10,
      denseWeight: 0.7,
      sparseWeight: 0.3,
      neverAllowLabels,
    });
  }

  async function served(neverAllow: string[] = []) {
    const results = await retriever(neverAllow).search(
      { query: QUERY, topK: 20 },
      ADMIN_SCOPE,
    );
    return [...new Set(results.map((r) => r.document.title))].sort();
  }

  async function documentId(externalId: string) {
    const r = await db.execute<{ id: string }>(
      sql`SELECT id FROM documents WHERE external_id = ${externalId}`,
    );
    return r.rows[0]!.id;
  }

  const serviceDeps = (neverAllowLabels: string[] = []) =>
    ({ db, neverAllowLabels }) as unknown as ServiceDeps;

  beforeEach(async () => {
    await truncateAll(db);
    open = await label("Open", 0, true);
    internal = await label("Internal", 10, false);
    await allow([open, internal], "both");
    openSource = await createCustomSource(db, "open", {}, { labelId: open });
    internalSource = await createCustomSource(
      db,
      "internal",
      {},
      {
        labelId: internal,
      },
    );
    await ingestAll();
  });

  it("serves both labels, and exposes the URL only where the label allows it", async () => {
    expect(await served()).toEqual([
      "internal lighthouse schedule",
      "open lighthouse schedule",
    ]);
    const results = sanitizeRetrievalResults(
      await retriever().search({ query: QUERY, topK: 20 }, ADMIN_SCOPE),
    );
    const byTitle = new Map(results.map((r) => [r.document.title, r]));
    const o = byTitle.get("open lighthouse schedule")!;
    const i = byTitle.get("internal lighthouse schedule")!;
    expect(o.document.url).toBe(URL("open-1"));
    expect(o.document.sensitivityLabel).toBe("Open");
    expect(i.document.url).toBeUndefined();
    expect(i.document.metadata.url).toBeUndefined();
    expect(i.document.sensitivityLabel).toBe("Internal");
  });

  it("a tightening removes documents from search and direct reads at once, before any sweep", async () => {
    const internalDoc = await documentId("internal-1");
    await allow([open], "drop internal");

    expect(await served()).toEqual(["open lighthouse schedule"]);
    await expect(
      getDocumentById(serviceDeps(), internalDoc, ADMIN_SCOPE),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Nothing has been swept yet: this is purely query-time enforcement.
    const q = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM documents WHERE quarantined_at IS NOT NULL`,
    );
    expect(q.rows[0]?.n).toBe("0");
  });

  it("the sweep quarantines with an audit row; loosening does not resurrect; a re-sync does", async () => {
    await allow([open], "drop internal");
    const swept = await sweepUnservableDocuments({
      db,
      neverAllow: [],
      reason: "policy tightened",
      log: pino({ level: "silent" }),
    });
    expect(swept.quarantined).toBe(1);
    const audit = await db.execute<{
      external_id: string;
      doc_class: string;
      rejection_reason: string;
    }>(
      sql`SELECT external_id, doc_class, rejection_reason FROM ingest_log
          WHERE action = 'quarantined'`,
    );
    expect(audit.rows).toEqual([
      {
        external_id: "internal-1",
        doc_class: "Internal",
        rejection_reason: expect.stringContaining("policy tightened"),
      },
    ]);

    await allow([open, internal], "loosen");
    expect(await served()).toEqual(["open lighthouse schedule"]);
    const internalDoc = await documentId("internal-1");
    await expect(
      getDocumentById(serviceDeps(), internalDoc, ADMIN_SCOPE),
    ).rejects.toBeInstanceOf(NotFoundError);

    // The next sync re-ingests it through the gate, which lifts the quarantine.
    await runOneIngestion(db, internalSource, docs("internal"));
    expect(await served()).toEqual([
      "internal lighthouse schedule",
      "open lighthouse schedule",
    ]);
  });

  it("a tightening that lands while a document is being ingested quarantines it at write, and a loosening does not resurrect it", async () => {
    // The gate reads the policy that still allows Internal; the tightening
    // commits before the write, as it would mid-ingest.
    const real = createDbLabelGate(db, []);
    let loads = 0;
    const staleGate = {
      // Load 1 is the run's audit-label read; load 2 is this document's gate.
      load: async () => {
        const snapshot = await real.load();
        if (++loads === 2) await allow([open], "tighten mid-ingest");
        return snapshot;
      },
    };
    const result = await runOneIngestion(
      db,
      internalSource,
      new FakeConnector([
        plainTextDoc({
          externalId: "internal-late",
          title: "internal late lighthouse schedule",
          text: `The ${QUERY} for late staff.`,
        }),
      ]),
      { labelGate: staleGate },
    );
    expect(result).toMatchObject({ documentsQuarantined: 1, chunksCreated: 0 });
    await allow([open, internal], "loosen");
    expect(await served()).not.toContain("internal late lighthouse schedule");
    const audit = await db.execute<{ action: string }>(
      sql`SELECT action FROM ingest_log WHERE external_id = 'internal-late'`,
    );
    expect(audit.rows.map((r) => r.action)).toEqual(["quarantined"]);
  });

  it("LABELS_NEVER_ALLOW withholds a label the stored policy allows, at query time", async () => {
    expect(await served(["OPEN"])).toEqual(["internal lighthouse schedule"]);
    const openDoc = await documentId("open-1");
    await expect(
      getDocumentById(serviceDeps(["open"]), openDoc, ADMIN_SCOPE),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("retiring a label withdraws its documents immediately", async () => {
    await retireLabel(db, internal, "e2e-admin");
    expect(await served()).toEqual(["open lighthouse schedule"]);
  });

  it("an empty allow-list serves nothing", async () => {
    await allow([], "nothing");
    expect(await served()).toEqual([]);
  });

  it("a document escalated to a non-exposing label keeps its URL withheld even when its final label exposes", async () => {
    // Escalation label ranks BELOW the starting label, so the final label is
    // the exposing one; the escalation label must still withhold the URL.
    const personal = await label("Personal", -5, false);
    await appendPolicyVersion(db, {
      allowedLabelIds: [open, internal, personal],
      identifierEscalationLabelId: personal,
      termEscalationLabelId: null,
      actor: "e2e-admin",
      reason: "identifiers are personal",
    });
    await runOneIngestion(
      db,
      openSource,
      new FakeConnector([
        plainTextDoc({
          externalId: "open-ssn",
          title: "open ssn lighthouse schedule",
          text: `The ${QUERY}. Contact SSN 123-45-6789.`,
          metadata: { url: URL("open-ssn") },
        }),
      ]),
    );
    const results = sanitizeRetrievalResults(
      await retriever().search({ query: QUERY, topK: 20 }, ADMIN_SCOPE),
    );
    const hit = results.find(
      (r) => r.document.title === "open ssn lighthouse schedule",
    );
    expect(hit?.document.sensitivityLabel).toBe("Open");
    expect(hit?.document.url).toBeUndefined();
    expect(hit?.document.metadata.url).toBeUndefined();
    // The document read path applies the same rule.
    const doc = await getDocumentById(
      serviceDeps(),
      await documentId("open-ssn"),
      ADMIN_SCOPE,
    );
    expect(doc.metadata.url).toBeUndefined();
  });

  it("a label edit applies to served documents at once: name and URL exposure", async () => {
    await updateLabel(
      db,
      internal,
      { name: "Staff", exposeSourceUrl: true },
      "e2e-admin",
    );
    const results = sanitizeRetrievalResults(
      await retriever().search({ query: QUERY, topK: 20 }, ADMIN_SCOPE),
    );
    const i = results.find((r) => r.document.sensitivityLabel === "Staff");
    expect(i?.document.url).toBe(URL("internal-1"));
  });
});
