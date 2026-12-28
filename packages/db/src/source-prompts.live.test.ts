import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray, sql } from "drizzle-orm";
import { getAuditLogRowsSince, logAskEvent } from "./audit-log.js";
import { createDb, type Db } from "./client.js";
import { isActivePromptConflict } from "./consumer-prompts.js";
import { applyMigrations } from "./migrate.js";
import { purgeSource } from "./queries.js";
import { sources } from "./schema.js";
import {
  getActiveSourcePrompt,
  getActiveSourcePrompts,
  putSourcePrompt,
  revokeSourcePrompt,
  type PutSourcePromptInput,
} from "./source-prompts.js";

/**
 * DB-backed, like consumer-prompts.live.test.ts: the advisory lock, the
 * transaction, the partial unique index, the FK cascade and the new audit
 * column are Postgres behaviour. Skipped without TEST_DATABASE_URL.
 * Every source row is created per run and deleted afterwards.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

maybe("source_prompts (live Postgres)", () => {
  let db: Db;
  let close: () => Promise<void>;
  const run = randomUUID().slice(0, 8);
  const ids: string[] = [];
  const makeSource = async (name: string): Promise<string> => {
    const [row] = await db
      .insert(sources)
      .values({ kind: "custom", name: `t-${run}-${name}`, config: {} })
      .returning({ id: sources.id });
    if (!row) throw new Error("setup: source insert");
    ids.push(row.id);
    return row.id;
  };
  const input = (
    sourceId: string,
    over: Partial<PutSourcePromptInput> = {},
  ): PutSourcePromptInput => ({
    sourceId,
    promptName: "generation-system",
    content: "Cite policy numbers.",
    contentSha256: "a".repeat(64),
    screening: {
      ok: true,
      screenerVersion: "1",
      findings: [],
      truncated: false,
    },
    screeningVersion: "1",
    actor: "tester",
    ...over,
  });

  beforeAll(async () => {
    await applyMigrations(URL!);
    ({ db, close } = createDb(URL!));
  });

  afterAll(async () => {
    if (ids.length > 0) {
      await db.delete(sources).where(inArray(sources.id, ids));
    }
    await db.execute(
      sql`DELETE FROM audit_log WHERE question_hash IN (${`q-${run}`}, ${`purge-${run}`})`,
    );
    await close();
  });

  it("puts, replaces (revoking with an actor) and reads the active row", async () => {
    const s = await makeSource("replace");
    const first = await putSourcePrompt(db, input(s));
    expect(first.status).toBe("ok");
    const second = await putSourcePrompt(
      db,
      input(s, { content: "Be brief.", actor: "admin-2" }),
    );
    expect(second).toMatchObject({
      status: "ok",
      replacedId: first.status === "ok" ? first.record.id : "",
    });
    const active = await getActiveSourcePrompt(db, s, "generation-system");
    expect(active).toMatchObject({ sourceId: s, content: "Be brief." });
    const rows = await db.execute(
      sql`SELECT revoked_at IS NOT NULL AS revoked, revoked_by, created_by
          FROM source_prompts WHERE source_id = ${s} ORDER BY created_at, id`,
    );
    expect(rows.rows).toHaveLength(2);
    expect(
      rows.rows.filter((r) => (r as { revoked: boolean }).revoked),
    ).toEqual([{ revoked: true, revoked_by: "admin-2", created_by: "tester" }]);
  });

  it("honours If-Match on replace (412 shape on a stale id or missing row)", async () => {
    const s = await makeSource("ifmatch");
    expect(
      await putSourcePrompt(db, input(s, { ifMatch: { kind: "any" } })),
    ).toEqual({ status: "precondition_failed", currentId: null });
    const put = await putSourcePrompt(db, input(s));
    if (put.status !== "ok") throw new Error("setup");
    expect(
      await putSourcePrompt(
        db,
        input(s, { ifMatch: { kind: "ids", ids: [randomUUID()] } }),
      ),
    ).toEqual({ status: "precondition_failed", currentId: put.record.id });
    const ok = await putSourcePrompt(
      db,
      input(s, { ifMatch: { kind: "ids", ids: [put.record.id] } }),
    );
    expect(ok.status).toBe("ok");
  });

  it("revokes, then reports not_found; revoke honours If-Match", async () => {
    const s = await makeSource("revoke");
    const put = await putSourcePrompt(db, input(s));
    if (put.status !== "ok") throw new Error("setup");
    const base = {
      sourceId: s,
      promptName: "generation-system",
      actor: "x",
    } as const;
    expect(
      await revokeSourcePrompt(db, {
        ...base,
        ifMatch: { kind: "ids", ids: [randomUUID()] },
      }),
    ).toEqual({ status: "precondition_failed", currentId: put.record.id });
    expect(await revokeSourcePrompt(db, base)).toEqual({
      status: "ok",
      id: put.record.id,
    });
    expect(await getActiveSourcePrompt(db, s, "generation-system")).toBeNull();
    expect(await revokeSourcePrompt(db, base)).toEqual({ status: "not_found" });
  });

  it("isolates sources: reads and revokes touch only the named source", async () => {
    const a = await makeSource("iso-a");
    const b = await makeSource("iso-b");
    const c = await makeSource("iso-c"); // never written
    const putA = await putSourcePrompt(db, input(a, { content: "A style." }));
    const putB = await putSourcePrompt(db, input(b, { content: "B style." }));
    if (putA.status !== "ok" || putB.status !== "ok") throw new Error("setup");

    expect(
      await getActiveSourcePrompt(db, a, "generation-system"),
    ).toMatchObject({ id: putA.record.id, sourceId: a, content: "A style." });
    expect(await getActiveSourcePrompt(db, c, "generation-system")).toBeNull();

    expect(
      await revokeSourcePrompt(db, {
        sourceId: a,
        promptName: "generation-system",
        actor: "x",
      }),
    ).toEqual({ status: "ok", id: putA.record.id });
    expect(await getActiveSourcePrompt(db, a, "generation-system")).toBeNull();
    expect(
      await getActiveSourcePrompt(db, b, "generation-system"),
    ).toMatchObject({ id: putB.record.id, sourceId: b, content: "B style." });
  });

  it("reads the active prompts of several sources in one call", async () => {
    const a = await makeSource("batch-a");
    const b = await makeSource("batch-b");
    const c = await makeSource("batch-c"); // never written
    const d = await makeSource("batch-d"); // written, then revoked
    const putA = await putSourcePrompt(db, input(a, { content: "A rules." }));
    await putSourcePrompt(db, input(b, { content: "B old." }));
    const putB = await putSourcePrompt(db, input(b, { content: "B new." }));
    await putSourcePrompt(db, input(d, { content: "D rules." }));
    await revokeSourcePrompt(db, {
      sourceId: d,
      promptName: "generation-system",
      actor: "x",
    });
    if (putA.status !== "ok" || putB.status !== "ok") throw new Error("setup");

    const active = await getActiveSourcePrompts(
      db,
      [a, b, c, d],
      "generation-system",
    );
    expect([...active.keys()].sort()).toEqual([a, b].sort());
    expect(active.get(a)).toMatchObject({
      id: putA.record.id,
      content: "A rules.",
    });
    expect(active.get(b)).toMatchObject({
      id: putB.record.id,
      content: "B new.",
    });
    expect(await getActiveSourcePrompts(db, [], "generation-system")).toEqual(
      new Map(),
    );
  });

  it("serializes concurrent writers: one active row, every write applied in turn", async () => {
    const s = await makeSource("concurrent");
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        putSourcePrompt(db, input(s, { content: `v${i}` })),
      ),
    );
    expect(results.every((r) => r.status === "ok")).toBe(true);
    const counts = await db.execute(
      sql`SELECT count(*)::int AS total,
                 count(*) FILTER (WHERE revoked_at IS NULL)::int AS active
          FROM source_prompts WHERE source_id = ${s}`,
    );
    expect(counts.rows[0]).toEqual({ total: 8, active: 1 });
  });

  it("the lock makes If-Match a real compare-and-swap: exactly one racer wins", async () => {
    const s = await makeSource("cas");
    const base = await putSourcePrompt(db, input(s));
    if (base.status !== "ok") throw new Error("setup");
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        putSourcePrompt(
          db,
          input(s, {
            content: `racer ${i}`,
            ifMatch: { kind: "ids", ids: [base.record.id] },
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(
      results.filter((r) => r.status === "precondition_failed"),
    ).toHaveLength(5);
  });

  it("the partial unique index backstops a second active row (maps to conflict)", async () => {
    const s = await makeSource("unique");
    await putSourcePrompt(db, input(s));
    const err = await db
      .execute(
        sql`INSERT INTO source_prompts
              (source_id, prompt_name, content, content_sha256,
               screening, screening_version, created_by)
            VALUES (${s}, 'generation-system', 'x', 'h',
                    '{}'::jsonb, '1', 'raw')`,
      )
      .catch((e: unknown) => e);
    expect(isActivePromptConflict(err, "source_prompts_active_unique")).toBe(
      true,
    );
    // The consumer constraint name must not claim a source-prompt violation.
    expect(isActivePromptConflict(err)).toBe(false);
  });

  it.each([
    ["prompt_name", "'claim-extraction'", "'x'"],
    ["content_length", "'generation-system'", "''"],
  ])("CHECK constraints refuse a bad %s", async (_col, name, content) => {
    const s = await makeSource(`check-${_col}`);
    const err = await db
      .execute(
        sql.raw(
          `INSERT INTO source_prompts (source_id, prompt_name, content,
             content_sha256, screening, screening_version, created_by)
           VALUES ('${s}', ${name}, ${content}, 'h', '{}'::jsonb, '1', 'raw')`,
        ),
      )
      .catch((e: unknown) => e);
    const code =
      (err as { code?: string }).code ??
      (err as { cause?: { code?: string } }).cause?.code;
    expect(code).toBe("23514");
  });

  it("purging the source deletes its prompt rows but not audit rows that reference them", async () => {
    const s = await makeSource("purge");
    const put = await putSourcePrompt(db, input(s));
    if (put.status !== "ok") throw new Error("setup");
    await logAskEvent(db, {
      principalKind: "scoped",
      principalSources: [],
      principalSubject: null,
      questionHash: `purge-${run}`,
      channel: "api",
      model: "m",
      embeddingProvider: "p",
      embeddingModel: "e",
      sourceIds: [s],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: "a",
      questionText: null,
      answerText: null,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: [put.record.id],
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });

    const purged = await purgeSource(db, s);
    expect(purged.deleted).toBe(true);

    const remaining = await db.execute(
      sql`SELECT count(*)::int AS n FROM source_prompts WHERE source_id = ${s}`,
    );
    expect(remaining.rows[0]).toEqual({ n: 0 });
    const audit = await db.execute(
      sql`SELECT source_prompt_id FROM audit_log
          WHERE question_hash = ${`purge-${run}`}`,
    );
    expect(audit.rows).toEqual([{ source_prompt_id: put.record.id }]);
    await db.execute(
      sql`DELETE FROM audit_log WHERE question_hash = ${`purge-${run}`}`,
    );
  });

  it("audit_log carries source_prompt_ids and ships it", async () => {
    const since = new Date(Date.now() - 1000);
    const promptId = randomUUID();
    const other = randomUUID();
    await logAskEvent(db, {
      principalKind: "scoped",
      principalSources: [],
      principalSubject: null,
      questionHash: `q-${run}`,
      channel: "api",
      model: "m",
      embeddingProvider: "p",
      embeddingModel: "e",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: "a",
      questionText: null,
      answerText: null,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: [promptId, other],
      systemPromptSha256: "b".repeat(64),
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });
    const shipped = (await getAuditLogRowsSince(db, since)).find(
      (r) => r.questionHash === `q-${run}`,
    );
    expect(shipped).toMatchObject({
      sourcePromptIds: [promptId, other],
      sourcePromptId: null,
    });
    expect(shipped).not.toHaveProperty("questionText");
    await db.execute(
      sql`DELETE FROM audit_log WHERE question_hash = ${`q-${run}`}`,
    );
  });

  it("a non-conflict write failure rejects with an error that carries no prompt content", async () => {
    const secret = `SECRET-PROMPT-${randomUUID()}`;
    const err = await putSourcePrompt(
      db,
      input(randomUUID(), { content: secret, actor: `actor-${secret}` }),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const e = err as Error;
    expect(e.message).toContain("23503");
    expect(e.cause).toBeUndefined();
    for (const form of [e.message, String(e), JSON.stringify(e)]) {
      expect(form).not.toContain(secret);
    }
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain(
      secret,
    );
  });
});
