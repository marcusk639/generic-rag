import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAuditLogRowsSince,
  getWeakResultAuditEvents,
  logAskEvent,
} from "@rag/db";
import type { Db } from "@rag/db";
import { signInternalScopeToken } from "@rag/core";
import { FakeConnector, FakeGenerator, plainTextDoc } from "@rag/test-fixtures";
import { createCustomSource, openTestDb } from "../helpers/db.js";
import { buildTestApi } from "../helpers/api.js";
import { runOneIngestion } from "../helpers/ingestion.js";
import { TEST_API_TOKEN, TEST_INTERNAL_SCOPE_SECRET } from "../env.js";

/**
 * Phase 3 (docs/archive/plans/PLAN-KB-GOVERNANCE-AND-USAGE-ANALYTICS.md): search-path audit
 * logging parity + `topScore`. Extended for SDD Task 4 (per-user-auth
 * follow-ups): threading the scope-assertion JWT's verified `sub` (AAD oid)
 * through to `audit_log.principal_subject`.
 *
 * Verified against a real, migrated Postgres (globalSetup runs
 * `packages/db/src/migrate.ts` before this file executes), for the same
 * reason Phase 2's `governance-taxonomy.spec.ts` is an e2e spec rather than a
 * `packages/db/src` unit test: `packages/db/src` tests are deliberately
 * DB-free stubs, and the property that matters here — that
 * `ALTER TABLE audit_log ADD COLUMN "endpoint" text NOT NULL DEFAULT 'ask'`
 * genuinely backfills every pre-existing row without a separate UPDATE — can
 * only be proven against a live column-default execution, not a mock.
 *
 * This spec does NOT use `truncateAll` (it doesn't clear `audit_log`, by
 * design — other specs never touch that table) and instead scopes each
 * assertion to a uniquely-hashed row so runs don't interfere with each other.
 */

/**
 * The services' audit write is fire-and-forget (`void logAskEvent(...)
 * .catch(...)`) so the HTTP response can return before the INSERT commits.
 * Poll briefly instead of assuming synchronous completion — a real gap,
 * observed directly: back-to-back /ask + /search injects in the same test
 * flaked on the second row without this.
 */
async function waitForAuditRow<T>(
  query: () => Promise<T | undefined>,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await query();
    if (row !== undefined) return row;
    if (Date.now() > deadline) {
      throw new Error(`audit_log row did not appear within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("E2E: audit_log search-path parity + backfill (Phase 3)", () => {
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(() => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
  });

  afterAll(async () => {
    await close();
  });

  it("audit_log has endpoint/top_score/principal_subject/embedding_provider/embedding_model with the expected types/defaults", async () => {
    const res = await db.execute<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_name = 'audit_log'
        AND column_name IN ('endpoint', 'top_score', 'principal_subject', 'embedding_provider', 'embedding_model', 'outcome', 'error_code', 'screened_out_count')
    `);

    const byName = new Map(res.rows.map((r) => [r.column_name, r]));

    const endpoint = byName.get("endpoint");
    expect(endpoint?.data_type).toBe("text");
    expect(endpoint?.is_nullable).toBe("NO");
    expect(endpoint?.column_default).toBe("'ask'::text");

    const topScore = byName.get("top_score");
    expect(topScore?.data_type).toBe("real");
    expect(topScore?.is_nullable).toBe("YES");
    expect(topScore?.column_default).toBeNull();

    const principalSubject = byName.get("principal_subject");
    expect(principalSubject?.data_type).toBe("text");
    expect(principalSubject?.is_nullable).toBe("YES");
    expect(principalSubject?.column_default).toBeNull();

    // Regulated-disclosure recordkeeping (P3, docs/archive/reviews/ISSUES-AND-OPTIMIZATIONS.md).
    // Nullable at the SQL level (a pre-existing row backfills to NULL) even
    // though AskEventRow/logAskEvent require it at the TypeScript layer for
    // every NEW row — mirrors endpoint/topScore's own nullable-but-required
    // pattern above.
    const embeddingProvider = byName.get("embedding_provider");
    expect(embeddingProvider?.data_type).toBe("text");
    expect(embeddingProvider?.is_nullable).toBe("YES");
    expect(embeddingProvider?.column_default).toBeNull();

    const embeddingModel = byName.get("embedding_model");
    expect(embeddingModel?.data_type).toBe("text");
    expect(embeddingModel?.is_nullable).toBe("YES");
    expect(embeddingModel?.column_default).toBeNull();

    const outcome = byName.get("outcome");
    expect(outcome?.data_type).toBe("text");
    expect(outcome?.is_nullable).toBe("NO");
    expect(outcome?.column_default).toBe("'ok'::text");

    const errorCode = byName.get("error_code");
    expect(errorCode?.data_type).toBe("text");
    expect(errorCode?.is_nullable).toBe("YES");
    expect(errorCode?.column_default).toBeNull();

    // 0024: null means screening never ran, so no default may claim otherwise.
    const screenedOut = byName.get("screened_out_count");
    expect(screenedOut?.data_type).toBe("integer");
    expect(screenedOut?.is_nullable).toBe("YES");
    expect(screenedOut?.column_default).toBeNull();
  });

  it("a row inserted WITHOUT specifying endpoint/top_score backfills to the column defaults — the exact mechanism a pre-existing row relies on", async () => {
    // Deliberately bypasses AskEventRow/logAskEvent (both now require endpoint/
    // topScore at the TypeScript layer) and inserts via raw SQL omitting both
    // columns entirely. This is the only way to prove the *SQL-level* default
    // — the same mechanism that backfilled every row that existed before this
    // migration ran — rather than merely proving the application code passes
    // a value through correctly (the next test covers that instead).
    const marker = `backfill-marker-${Date.now()}-${Math.random()}`;
    await db.execute(sql`
      INSERT INTO audit_log (
        principal_kind, question_hash, channel, source_ids, chunk_ids,
        doc_ids, retrieved_count
      ) VALUES (
        'admin', ${marker}, 'api', '{}', '{}', '{}', 0
      )
    `);

    const [row] = await db
      .execute<{
        endpoint: string;
        top_score: number | null;
        outcome: string;
        error_code: string | null;
        screened_out_count: number | null;
      }>(
        sql`SELECT endpoint, top_score, outcome, error_code, screened_out_count FROM audit_log WHERE question_hash = ${marker}`,
      )
      .then((r) => r.rows);

    expect(row?.endpoint).toBe("ask");
    expect(row?.top_score).toBeNull();
    expect(row?.outcome).toBe("ok");
    expect(row?.error_code).toBeNull();
    expect(row?.screened_out_count).toBeNull();
  });

  describe("failed and aborted rows", () => {
    const write = (
      marker: string,
      suffix: string,
      outcome: "ok" | "error" | "aborted",
      errorCode: string | null,
    ) =>
      logAskEvent(db, {
        principalKind: "admin",
        principalSources: null,
        principalSubject: null,
        questionHash: `${marker}-${suffix}`,
        questionText: null,
        answerText: null,
        channel: "web",
        model: null,
        embeddingProvider: "test-embedding-provider",
        embeddingModel: "test-embedding-model",
        // The digest selects these: nothing retrieved looks like a docs gap.
        sourceIds: [marker],
        chunkIds: [],
        docIds: [],
        retrievedCount: 0,
        endpoint: "ask",
        topScore: null,
        answerId: null,
        consumerId: null,
        consumerPromptId: null,
        sourcePromptIds: null,
        systemPromptSha256: null,
        outcome,
        errorCode,
        screenedOutCount: null,
      });

    it("are stored with their outcome and code, and reach neither reader while their ok twin reaches both", async () => {
      const marker = `outcome-${Date.now()}-${Math.random()}`;
      const since = new Date(Date.now() - 60_000);
      await write(marker, "ok", "ok", null);
      await write(marker, "error", "error", "COMPLIANCE_VIOLATION");
      await write(marker, "aborted", "aborted", null);

      const stored = await db.execute<{
        question_hash: string;
        channel: string;
        outcome: string;
        error_code: string | null;
      }>(sql`
        SELECT question_hash, channel, outcome, error_code FROM audit_log
        WHERE question_hash LIKE ${`${marker}-%`}
        ORDER BY question_hash
      `);
      expect(stored.rows).toEqual([
        {
          question_hash: `${marker}-aborted`,
          channel: "web",
          outcome: "aborted",
          error_code: null,
        },
        {
          question_hash: `${marker}-error`,
          channel: "web",
          outcome: "error",
          error_code: "COMPLIANCE_VIOLATION",
        },
        {
          question_hash: `${marker}-ok`,
          channel: "web",
          outcome: "ok",
          error_code: null,
        },
      ]);

      const shipped = (await getAuditLogRowsSince(db, since)).filter((r) =>
        r.questionHash.startsWith(`${marker}-`),
      );
      expect(shipped.map((r) => r.questionHash)).toEqual([`${marker}-ok`]);

      const weak = await getWeakResultAuditEvents(db, {
        since,
        minScore: 0.3,
      });
      expect(weak.filter((r) => r.sourceIds.includes(marker))).toHaveLength(1);
    });
  });

  it("logAskEvent writes endpoint='search' and a populated topScore end-to-end through the real application code path", async () => {
    const marker = `search-marker-${Date.now()}-${Math.random()}`;
    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: marker,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds: ["11111111-1111-1111-1111-111111111111"],
      chunkIds: ["22222222-2222-2222-2222-222222222222"],
      docIds: ["33333333-3333-3333-3333-333333333333"],
      retrievedCount: 1,
      endpoint: "search",
      topScore: 0.87,
      // search-path rows legitimately carry a null answer_id (there is no
      // generated answer to attribute feedback to). The row is identified
      // via questionHash (marker) below, so answerId is not load-bearing
      // for identification here.
      answerId: null,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const [row] = await db
      .execute<{ endpoint: string; top_score: number | null }>(
        sql`SELECT endpoint, top_score FROM audit_log WHERE question_hash = ${marker}`,
      )
      .then((r) => r.rows);

    expect(row?.endpoint).toBe("search");
    expect(row?.top_score).toBeCloseTo(0.87, 5);
  });

  it("logAskEvent writes endpoint='ask' and a null topScore when nothing was retrieved", async () => {
    const marker = `ask-empty-marker-${Date.now()}-${Math.random()}`;
    await logAskEvent(db, {
      principalKind: "scoped",
      principalSources: ["44444444-4444-4444-4444-444444444444"],
      principalSubject: null,
      questionHash: marker,
      questionText: null,
      answerText: null,
      channel: "api",
      model: "gemini-1.5-flash",
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: marker,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const [row] = await db
      .execute<{ endpoint: string; top_score: number | null }>(
        sql`SELECT endpoint, top_score FROM audit_log WHERE question_hash = ${marker}`,
      )
      .then((r) => r.rows);

    expect(row?.endpoint).toBe("ask");
    expect(row?.top_score).toBeNull();
  });

  it("logAskEvent writes a populated principal_subject when the row carries one", async () => {
    const marker = `subject-marker-${Date.now()}-${Math.random()}`;
    await logAskEvent(db, {
      principalKind: "scoped",
      principalSources: ["55555555-5555-5555-5555-555555555555"],
      principalSubject: "aad-oid-direct-1",
      questionHash: marker,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: marker,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const [row] = await db
      .execute<{ principal_subject: string | null }>(
        sql`SELECT principal_subject FROM audit_log WHERE question_hash = ${marker}`,
      )
      .then((r) => r.rows);

    expect(row?.principal_subject).toBe("aad-oid-direct-1");
  });

  it("logAskEvent writes a null principal_subject for an admin principal (no per-user JWT involved)", async () => {
    const marker = `subject-null-marker-${Date.now()}-${Math.random()}`;
    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: marker,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: marker,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const [row] = await db
      .execute<{ principal_subject: string | null }>(
        sql`SELECT principal_subject FROM audit_log WHERE question_hash = ${marker}`,
      )
      .then((r) => r.rows);

    expect(row?.principal_subject).toBeNull();
  });

  it("logAskEvent persists the answerId, distinct from questionHash", async () => {
    const marker = `answer-id-marker-${Date.now()}-${Math.random()}`;
    const answerId = `a-log-${Date.now()}-${Math.random()}`;
    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: marker,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const [row] = await db
      .execute<{ answer_id: string | null }>(
        sql`SELECT answer_id FROM audit_log WHERE question_hash = ${marker}`,
      )
      .then((r) => r.rows);

    expect(row?.answer_id).toBe(answerId);
  });

  it("a real /ask request authenticated via a scope-assertion JWT records the JWT's sub as principal_subject", async () => {
    // End-to-end through the actual HTTP layer: sign a BFF-style
    // scope-assertion JWT with a known `sub`, hit a real Fastify /ask route
    // (InternalScopeAuthProvider verifies it and resolves a scoped Principal
    // carrying that subject — see packages/core/src/internal-scope-auth.ts),
    // and confirm the resulting audit_log row's principal_subject matches.
    const sourceId = await createCustomSource(db, "audit-subject-e2e-source");
    await runOneIngestion(
      db,
      sourceId,
      new FakeConnector([
        plainTextDoc({
          externalId: "audit-subject-doc",
          title: "Audit Subject Doc",
          text: "Per-user audit attribution threads the verified JWT subject through to audit_log.",
        }),
      ]),
    );

    const generator = new FakeGenerator();
    const { inject, close: closeApi } = await buildTestApi({ db, generator });
    try {
      const subject = `aad-oid-e2e-${Date.now()}`;
      const token = await signInternalScopeToken(
        { sub: subject, allowedSourceIds: [sourceId] },
        TEST_INTERNAL_SCOPE_SECRET,
      );
      const question = `what does per-user audit attribution do? ${Date.now()}-${Math.random()}`;

      const res = await inject({
        method: "POST",
        url: "/ask",
        headers: { authorization: `Bearer ${token}` },
        payload: { question },
      });
      expect(res.statusCode).toBe(200);

      const expectedHash = createHash("sha256").update(question).digest("hex");
      // The service audits with `void logAskEvent(...)` (packages/services/src/audit.ts),
      // so the row is written AFTER the response is sent. Querying straight
      // after `inject` resolves is a race the CI runner loses under load —
      // hence waitForAuditRow, same as the two tests below.
      const row = await waitForAuditRow(() =>
        db
          .execute<{
            principal_subject: string | null;
            principal_kind: string;
          }>(
            sql`SELECT principal_subject, principal_kind FROM audit_log WHERE question_hash = ${expectedHash}`,
          )
          .then((r) => r.rows[0]),
      );

      expect(row.principal_kind).toBe("scoped");
      expect(row.principal_subject).toBe(subject);
    } finally {
      await closeApi();
    }
  });

  it("a real /ask and /search request record the embedding provider/model used (regulated-disclosure trail)", async () => {
    // Previously: /ask logged only the generation model (null for /search,
    // which has none); the embedding provider that processes the query text
    // on EVERY call — the actual disclosure event — was never recorded
    // at all. buildTestApi wires a real FakeEmbedder into Deps (same
    // embedder instance the route reads deps.embedder.name/.model from), so
    // this proves the wiring end-to-end rather than just the schema shape.
    const sourceId = await createCustomSource(db, "audit-provider-e2e-source");
    await runOneIngestion(
      db,
      sourceId,
      new FakeConnector([
        plainTextDoc({
          externalId: "audit-provider-doc",
          title: "Audit Provider Doc",
          text: "Disclosure recordkeeping tracks which provider processed a query.",
        }),
      ]),
    );

    const generator = new FakeGenerator();
    const { inject, close: closeApi } = await buildTestApi({ db, generator });
    try {
      const question = `what tracks disclosure recordkeeping? ${Date.now()}-${Math.random()}`;
      const askRes = await inject({
        method: "POST",
        url: "/ask",
        headers: { authorization: `Bearer ${TEST_API_TOKEN}` },
        payload: { question },
      });
      expect(askRes.statusCode).toBe(200);

      const askHash = createHash("sha256").update(question).digest("hex");
      const askRow = await waitForAuditRow(() =>
        db
          .execute<{
            embedding_provider: string | null;
            embedding_model: string | null;
          }>(
            sql`SELECT embedding_provider, embedding_model FROM audit_log WHERE question_hash = ${askHash}`,
          )
          .then((r) => r.rows[0]),
      );
      expect(askRow.embedding_provider).toBe("local");
      expect(askRow.embedding_model).toBe("fake-bow-768");

      const query = `disclosure recordkeeping query ${Date.now()}-${Math.random()}`;
      const searchRes = await inject({
        method: "POST",
        url: "/search",
        headers: { authorization: `Bearer ${TEST_API_TOKEN}` },
        payload: { query },
      });
      expect(searchRes.statusCode).toBe(200);

      const searchHash = createHash("sha256").update(query).digest("hex");
      const searchRow = await waitForAuditRow(() =>
        db
          .execute<{
            embedding_provider: string | null;
            embedding_model: string | null;
          }>(
            sql`SELECT embedding_provider, embedding_model FROM audit_log WHERE question_hash = ${searchHash}`,
          )
          .then((r) => r.rows[0]),
      );
      // /search has no generation model, but it still embeds the query, so
      // this must be populated exactly like /ask's row above.
      expect(searchRow.embedding_provider).toBe("local");
      expect(searchRow.embedding_model).toBe("fake-bow-768");
    } finally {
      await closeApi();
    }
  });
});
