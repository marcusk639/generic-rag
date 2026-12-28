import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getWeakResultAuditEvents, logAskEvent } from "@rag/db";
import type { Db } from "@rag/db";
import { createQueue, enqueueAclRefresh, JOB_NAMES } from "@rag/ingestion";
import type { PgBoss } from "pg-boss";
import { env } from "../env.js";
import { openTestDb } from "../helpers/db.js";

/**
 * Phase 4 (docs/archive/plans/PLAN-KB-GOVERNANCE-AND-USAGE-ANALYTICS.md): the
 * documentation-gap digest — the first recurring (pg-boss `schedule()`) job
 * in this codebase.
 *
 * Two things here specifically need a real Postgres rather than a mock:
 *   1. `getWeakResultAuditEvents`'s SQL predicate (retrievedCount = 0 OR
 *      array_length(chunkIds, 1) IS NULL OR topScore < minScore) — proving it
 *      actually excludes a "fine" row, not just that it compiles.
 *   2. `boss.schedule()` — this pg-boss API has never been called anywhere in
 *      this codebase before. This is the "spike/smoke test" the plan calls
 *      for: confirm it registers a row in `<schema>.schedule` with the
 *      configured cron/tz, rather than trusting the type signature alone.
 *
 * Does not use `truncateAll` (audit_log is intentionally never truncated by
 * any spec — see audit-log-parity.spec.ts) — each assertion scopes to a
 * unique per-run sourceId/questionHash so runs don't interfere.
 */
describe("E2E: getWeakResultAuditEvents (Phase 4)", () => {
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

  it("returns zero-result, empty-chunk, and weak-score rows but excludes a fine/strong-score row", async () => {
    const marker = `docs-gap-${Date.now()}-${Math.random()}`;
    const sourceIds = [`source-${marker}`];
    const minScore = 0.3;

    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: `${marker}-zero-retrieved`,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds,
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: `${marker}-zero-retrieved`,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: `${marker}-weak-score`,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds,
      chunkIds: ["chunk-1"],
      docIds: ["doc-1"],
      retrievedCount: 1,
      endpoint: "search",
      topScore: 0.1, // below minScore
      answerId: `${marker}-weak-score`,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: `${marker}-fine`,
      questionText: null,
      answerText: null,
      channel: "api",
      model: null,
      embeddingProvider: "test-embedding-provider",
      embeddingModel: "test-embedding-model",
      sourceIds,
      chunkIds: ["chunk-2"],
      docIds: ["doc-2"],
      retrievedCount: 1,
      endpoint: "ask",
      topScore: 0.9, // well above minScore — must be excluded
      answerId: `${marker}-fine`,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const since = new Date(Date.now() - 60_000);
    const rows = await getWeakResultAuditEvents(db, { since, minScore });
    // `getWeakResultAuditEvents` returns a narrow projection (no
    // `questionHash` — see its doc comment), so "mine" is identified by the
    // unique per-run `sourceIds` marker, and each expected row is
    // distinguished by its (endpoint, retrievedCount, topScore) shape rather
    // than by a hash.
    const mine = rows.filter((r) => r.sourceIds[0] === sourceIds[0]);

    expect(mine).toHaveLength(2);
    expect(mine).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: "ask",
          retrievedCount: 0,
          topScore: null,
        }),
        expect.objectContaining({
          endpoint: "search",
          retrievedCount: 1,
          topScore: 0.1,
        }),
      ]),
    );
    // The "fine" row (topScore 0.9, well above minScore) must be excluded.
    expect(mine.some((r) => r.topScore === 0.9)).toBe(false);
  });

  it("excludes rows whose passages screening removed, but keeps a row where it removed none", async () => {
    const marker = `docs-gap-screened-${Date.now()}-${Math.random()}`;
    const sourceIds = [`source-${marker}`];
    const weak = (
      suffix: string,
      screenedOutCount: number | null,
      retrieved: { chunkIds: string[]; topScore: number | null },
    ) =>
      logAskEvent(db, {
        principalKind: "admin",
        principalSources: null,
        principalSubject: null,
        questionHash: `${marker}-${suffix}`,
        questionText: null,
        answerText: null,
        channel: "api",
        model: null,
        embeddingProvider: "test-embedding-provider",
        embeddingModel: "test-embedding-model",
        sourceIds,
        chunkIds: retrieved.chunkIds,
        docIds: [],
        retrievedCount: retrieved.chunkIds.length,
        endpoint: "search",
        topScore: retrieved.topScore,
        answerId: null,
        consumerId: null,
        consumerPromptId: null,
        sourcePromptIds: null,
        systemPromptSha256: null,
        outcome: "ok",
        errorCode: null,
        screenedOutCount,
      });
    const emptied = { chunkIds: [], topScore: null };
    // Every result screened out: looks empty, but the corpus had matches.
    await weak("all-screened", 3, emptied);
    // Some screened out and the rest weak: the best match may be the one removed.
    await weak("some-screened", 1, { chunkIds: ["c-1"], topScore: 0.1 });
    // Screening ran and removed nothing: still a gap.
    await weak("none-screened", 0, emptied);

    const rows = await getWeakResultAuditEvents(db, {
      since: new Date(Date.now() - 60_000),
      minScore: 0.3,
    });
    const mine = rows.filter((r) => r.sourceIds[0] === sourceIds[0]);
    expect(mine).toEqual([
      expect.objectContaining({ retrievedCount: 0, screenedOutCount: 0 }),
    ]);
  });

  it("excludes rows older than `since` even if they'd otherwise be weak", async () => {
    const marker = `docs-gap-old-${Date.now()}-${Math.random()}`;
    const sourceIds = [`source-${marker}`];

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
      sourceIds,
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

    // `since` in the future relative to the row we just inserted.
    const since = new Date(Date.now() + 60_000);
    const rows = await getWeakResultAuditEvents(db, { since, minScore: 0.3 });
    expect(rows.some((r) => r.sourceIds[0] === sourceIds[0])).toBe(false);
  });
});

describe("E2E: pg-boss recurring schedule spike (Phase 4, first use of boss.schedule() in this codebase)", () => {
  let boss: PgBoss;
  let db: Db;
  let close: () => Promise<void>;

  const CRON = "0 6 * * 1";
  const TZ = "America/Chicago";

  beforeAll(async () => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
    boss = await createQueue({
      databaseUrl: env.databaseUrl,
      schema: env.pgBossSchema,
      docsGapDigestCron: CRON,
      docsGapDigestTz: TZ,
      shipAuditLogCron: "0 * * * *",
      shipAuditLogTz: "UTC",
      aclRefreshCron: "*/30 * * * *",
      aclRefreshTz: "UTC",
    });
  });

  afterAll(async () => {
    await boss.stop({ graceful: false, close: true });
    await close();
  });

  it("registers docsGapDigest in <schema>.schedule with the configured cron/tz", async () => {
    const res = await db.execute<{
      name: string;
      cron: string;
      timezone: string | null;
    }>(
      sql`SELECT name, cron, timezone FROM ${sql.raw(
        env.pgBossSchema,
      )}.schedule WHERE name = ${JOB_NAMES.docsGapDigest}`,
    );

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]?.cron).toBe(CRON);
    expect(res.rows[0]?.timezone).toBe(TZ);
  });

  it("getSchedules() surfaces the same registration through the public pg-boss API", async () => {
    const schedules = await boss.getSchedules();
    const mine = schedules.find((s) => s.name === JOB_NAMES.docsGapDigest);
    expect(mine).toBeDefined();
    expect(mine?.cron).toBe(CRON);
  });

  it("registers the ACL refresh tick and keeps one queued refresh per source (stately)", async () => {
    const schedules = await boss.getSchedules();
    const tick = schedules.find(
      (s) => s.name === JOB_NAMES.refreshAclsSchedule,
    );
    expect(tick?.cron).toBe("*/30 * * * *");

    const sourceId = randomUUID();
    const first = await enqueueAclRefresh(boss, { sourceId });
    const duplicate = await enqueueAclRefresh(boss, { sourceId });
    const otherSource = await enqueueAclRefresh(boss, {
      sourceId: randomUUID(),
    });
    expect(first).toEqual(expect.any(String));
    expect(duplicate).toBeNull();
    expect(otherSource).toEqual(expect.any(String));
    await boss.deleteJob(JOB_NAMES.refreshAcls, [first!, otherSource!]);
  });

  it("re-calling createQueue upserts (does not duplicate) the schedule row", async () => {
    const secondBoss = await createQueue({
      databaseUrl: env.databaseUrl,
      schema: env.pgBossSchema,
      docsGapDigestCron: CRON,
      docsGapDigestTz: "UTC", // changed tz — proves the upsert updates in place
      shipAuditLogCron: "0 * * * *",
      shipAuditLogTz: "UTC",
      aclRefreshCron: "*/30 * * * *",
      aclRefreshTz: "UTC",
    });
    try {
      const res = await db.execute<{ name: string; timezone: string | null }>(
        sql`SELECT name, timezone FROM ${sql.raw(
          env.pgBossSchema,
        )}.schedule WHERE name = ${JOB_NAMES.docsGapDigest}`,
      );
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]?.timezone).toBe("UTC");
    } finally {
      await secondBoss.stop({ graceful: false, close: true });
    }
  });
});
