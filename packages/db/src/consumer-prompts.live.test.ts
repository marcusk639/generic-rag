import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray, sql } from "drizzle-orm";
import { getAuditLogRowsSince, logAskEvent } from "./audit-log.js";
import { createDb, type Db } from "./client.js";
import {
  getActiveConsumerPrompt,
  isActivePromptConflict,
  putConsumerPrompt,
  revokeConsumerPrompt,
  type PutConsumerPromptInput,
} from "./consumer-prompts.js";
import { applyMigrations } from "./migrate.js";
import { auditLog, consumerPrompts } from "./schema.js";

/**
 * DB-backed: the advisory lock, the transaction, the partial unique index,
 * the CHECK constraints and the new audit columns are Postgres behaviour, so
 * a stub would only prove the code calls them. Skipped without
 * TEST_DATABASE_URL (run `pnpm docker:up`, point it at that database).
 * Migrations are applied first (idempotent). Every row written uses a
 * per-run consumer id and is deleted afterwards.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

maybe("consumer_prompts (live Postgres)", () => {
  let db: Db;
  let close: () => Promise<void>;
  const run = randomUUID().slice(0, 8);
  const ids: string[] = [];
  const consumer = (name: string) => {
    const id = `t-${run}-${name}`;
    ids.push(id);
    return id;
  };
  const input = (
    consumerId: string,
    over: Partial<PutConsumerPromptInput> = {},
  ): PutConsumerPromptInput => ({
    consumerId,
    promptName: "generation-system",
    mode: "combine",
    content: "Answer cheerfully.",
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
      await db
        .delete(consumerPrompts)
        .where(inArray(consumerPrompts.consumerId, ids));
      await db.delete(auditLog).where(inArray(auditLog.consumerId, ids));
    }
    await close();
  });

  it("puts, replaces (revoking with an actor) and reads the active row", async () => {
    const c = consumer("replace");
    const first = await putConsumerPrompt(db, input(c));
    expect(first.status).toBe("ok");
    const second = await putConsumerPrompt(
      db,
      input(c, { mode: "replace", content: "Be brief.", actor: "admin-2" }),
    );
    expect(second).toMatchObject({
      status: "ok",
      replacedId: first.status === "ok" ? first.record.id : "",
    });
    const active = await getActiveConsumerPrompt(db, c, "generation-system");
    expect(active).toMatchObject({ mode: "replace", content: "Be brief." });
    const rows = await db.execute(
      sql`SELECT revoked_at IS NOT NULL AS revoked, revoked_by, created_by
          FROM consumer_prompts WHERE consumer_id = ${c} ORDER BY created_at, id`,
    );
    expect(rows.rows).toHaveLength(2);
    const revoked = rows.rows.filter(
      (r) => (r as { revoked: boolean }).revoked,
    );
    expect(revoked).toEqual([
      { revoked: true, revoked_by: "admin-2", created_by: "tester" },
    ]);
  });

  it("honours If-Match on replace (412 shape on a stale id or missing row)", async () => {
    const c = consumer("ifmatch");
    expect(
      await putConsumerPrompt(db, input(c, { ifMatch: { kind: "any" } })),
    ).toEqual({ status: "precondition_failed", currentId: null });
    const put = await putConsumerPrompt(db, input(c));
    if (put.status !== "ok") throw new Error("setup");
    expect(
      await putConsumerPrompt(
        db,
        input(c, { ifMatch: { kind: "ids", ids: [randomUUID()] } }),
      ),
    ).toEqual({ status: "precondition_failed", currentId: put.record.id });
    const ok = await putConsumerPrompt(
      db,
      input(c, { ifMatch: { kind: "ids", ids: [put.record.id] } }),
    );
    expect(ok.status).toBe("ok");
  });

  it("revokes, then reports not_found; revoke honours If-Match", async () => {
    const c = consumer("revoke");
    const put = await putConsumerPrompt(db, input(c));
    if (put.status !== "ok") throw new Error("setup");
    expect(
      await revokeConsumerPrompt(db, {
        consumerId: c,
        promptName: "generation-system",
        actor: "x",
        ifMatch: { kind: "ids", ids: [randomUUID()] },
      }),
    ).toEqual({ status: "precondition_failed", currentId: put.record.id });
    expect(
      await revokeConsumerPrompt(db, {
        consumerId: c,
        promptName: "generation-system",
        actor: "x",
      }),
    ).toEqual({ status: "ok", id: put.record.id });
    expect(
      await getActiveConsumerPrompt(db, c, "generation-system"),
    ).toBeNull();
    expect(
      await revokeConsumerPrompt(db, {
        consumerId: c,
        promptName: "generation-system",
        actor: "x",
      }),
    ).toEqual({ status: "not_found" });
  });

  it("isolates consumers: reads and revokes touch only the named consumer", async () => {
    const a = consumer("iso-a");
    const b = consumer("iso-b");
    const c = consumer("iso-c"); // never written
    const putA = await putConsumerPrompt(db, input(a, { content: "A style." }));
    const putB = await putConsumerPrompt(db, input(b, { content: "B style." }));
    if (putA.status !== "ok" || putB.status !== "ok") throw new Error("setup");

    expect(
      await getActiveConsumerPrompt(db, a, "generation-system"),
    ).toMatchObject({ id: putA.record.id, consumerId: a, content: "A style." });
    expect(
      await getActiveConsumerPrompt(db, c, "generation-system"),
    ).toBeNull();

    expect(
      await revokeConsumerPrompt(db, {
        consumerId: a,
        promptName: "generation-system",
        actor: "x",
      }),
    ).toEqual({ status: "ok", id: putA.record.id });
    expect(
      await getActiveConsumerPrompt(db, a, "generation-system"),
    ).toBeNull();
    expect(
      await getActiveConsumerPrompt(db, b, "generation-system"),
    ).toMatchObject({ id: putB.record.id, consumerId: b, content: "B style." });
  });

  it("serializes concurrent writers: one active row, every write applied in turn", async () => {
    const c = consumer("concurrent");
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        putConsumerPrompt(db, input(c, { content: `v${i}` })),
      ),
    );
    expect(results.every((r) => r.status === "ok")).toBe(true);
    const counts = await db.execute(
      sql`SELECT count(*)::int AS total,
                 count(*) FILTER (WHERE revoked_at IS NULL)::int AS active
          FROM consumer_prompts WHERE consumer_id = ${c}`,
    );
    expect(counts.rows[0]).toEqual({ total: 8, active: 1 });
  });

  it("the lock makes If-Match a real compare-and-swap: exactly one racer wins", async () => {
    const c = consumer("cas");
    const base = await putConsumerPrompt(db, input(c));
    if (base.status !== "ok") throw new Error("setup");
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        putConsumerPrompt(
          db,
          input(c, {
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
    const c = consumer("unique");
    await putConsumerPrompt(db, input(c));
    const err = await db
      .execute(
        sql`INSERT INTO consumer_prompts
              (consumer_id, prompt_name, mode, content, content_sha256,
               screening, screening_version, created_by)
            VALUES (${c}, 'generation-system', 'combine', 'x', 'h',
                    '{}'::jsonb, '1', 'raw')`,
      )
      .catch((e: unknown) => e);
    expect(isActivePromptConflict(err)).toBe(true);
  });

  it.each([
    ["mode", "'merge'", "'generation-system'", "'ok-id'"],
    ["prompt_name", "'combine'", "'claim-extraction'", "'ok-id'"],
    ["consumer_id", "'combine'", "'generation-system'", "'oidc:web'"],
  ])("CHECK constraints refuse a bad %s", async (_col, mode, name, cid) => {
    const err = await db
      .execute(
        sql.raw(
          `INSERT INTO consumer_prompts (consumer_id, prompt_name, mode, content,
             content_sha256, screening, screening_version, created_by)
           VALUES (${cid}, ${name}, ${mode}, 'x', 'h', '{}'::jsonb, '1', 'raw')`,
        ),
      )
      .catch((e: unknown) => e);
    const code =
      (err as { code?: string }).code ??
      (err as { cause?: { code?: string } }).cause?.code;
    expect(code).toBe("23514");
  });

  it("audit_log carries the provenance columns and ships them", async () => {
    const c = consumer("audit");
    const since = new Date(Date.now() - 1000);
    const promptId = randomUUID();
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
      consumerId: c,
      consumerPromptId: promptId,
      sourcePromptId: null,
      systemPromptSha256: "b".repeat(64),
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    });
    const shipped = (await getAuditLogRowsSince(db, since)).find(
      (r) => r.questionHash === `q-${run}`,
    );
    expect(shipped).toMatchObject({
      consumerId: c,
      consumerPromptId: promptId,
      sourcePromptId: null,
      systemPromptSha256: "b".repeat(64),
    });
    expect(shipped).not.toHaveProperty("questionText");
  });

  it("a non-conflict write failure rejects with an error that carries no prompt content", async () => {
    const secret = `SECRET-PROMPT-${randomUUID()}`;
    const err = await putConsumerPrompt(
      db,
      input(consumer("leak"), {
        content: secret,
        actor: `actor-${secret}`,
        promptName: "bogus" as never,
      }),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const e = err as Error;
    expect(e.message).toContain("23514");
    expect(e.cause).toBeUndefined();
    for (const form of [e.message, String(e), JSON.stringify(e)]) {
      expect(form).not.toContain(secret);
    }
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain(
      secret,
    );
  });
});
