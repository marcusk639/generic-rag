import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  getAuditLogRowsSince,
  getWeakResultAuditEvents,
  logAskEvent,
  type AskEventRow,
} from "./audit-log.js";
import type { Db } from "./client.js";

/**
 * DB-free: what each reader ASKS for, rendered from its real WHERE clause. That
 * the predicate then excludes a failed row is proved against Postgres in
 * `tests/e2e/src/specs/audit-log-parity.spec.ts`.
 */
function capturingDb() {
  const captured: { where?: SQL; columns?: Record<string, unknown> } = {};
  const query = Object.assign(Promise.resolve([]), {
    orderBy: async () => [],
  });
  const db = {
    select: (columns: Record<string, unknown>) => {
      captured.columns = columns;
      return {
        from: () => ({
          where: (condition: SQL) => {
            captured.where = condition;
            return query;
          },
        }),
      };
    },
  } as unknown as Db;
  return { db, captured };
}

function renderedWhere(condition: SQL | undefined) {
  return new PgDialect().sqlToQuery(condition!);
}

const OK_FILTER = /"audit_log"\."outcome" = \$\d+/;

describe("audit_log readers see only successful requests", () => {
  it.each([
    ["the first-ever tick", null],
    ["a later tick", new Date("2026-01-01T00:00:00Z")],
  ])("getAuditLogRowsSince filters on outcome on %s", async (_l, since) => {
    const { db, captured } = capturingDb();
    await getAuditLogRowsSince(db, since);
    const { sql, params } = renderedWhere(captured.where);
    expect(sql).toMatch(OK_FILTER);
    expect(params).toContain("ok");
  });

  it("getWeakResultAuditEvents filters on outcome at the top level, not inside the OR", async () => {
    const { db, captured } = capturingDb();
    await getWeakResultAuditEvents(db, {
      since: new Date("2026-01-01T00:00:00Z"),
      minScore: 0.3,
    });
    const { sql, params } = renderedWhere(captured.where);
    expect(params).toContain("ok");
    // Inside the OR, a failed row with retrieved_count = 0 would still match.
    expect(sql.slice(0, sql.indexOf(" or "))).toMatch(OK_FILTER);
  });

  it("getWeakResultAuditEvents skips rows screening removed passages from, at the top level", async () => {
    const { db, captured } = capturingDb();
    await getWeakResultAuditEvents(db, {
      since: new Date("2026-01-01T00:00:00Z"),
      minScore: 0.3,
    });
    const { sql } = renderedWhere(captured.where);
    // Outside the OR: an emptied result (retrieved_count = 0) must not match.
    expect(sql.slice(0, sql.indexOf(" or "))).toContain(
      'coalesce("audit_log"."screened_out_count", 0) = 0',
    );
    expect(Object.keys(captured.columns!)).toContain("screenedOutCount");
  });

  it("getWeakResultAuditEvents reads only ask and search rows, at the top level", async () => {
    const { db, captured } = capturingDb();
    await getWeakResultAuditEvents(db, {
      since: new Date("2026-01-01T00:00:00Z"),
      minScore: 0.3,
    });
    const { sql, params } = renderedWhere(captured.where);
    // A download row has no chunks: inside the OR it would count as a gap.
    const topLevel = sql.slice(0, sql.indexOf(" or "));
    const match = /"audit_log"\."endpoint" in \(\$(\d+), \$(\d+)\)/.exec(
      topLevel,
    );
    expect(match).not.toBeNull();
    const bound = [match![1], match![2]].map((n) => params[Number(n) - 1]);
    expect(bound.sort()).toEqual(["ask", "search"]);
  });

  it("getAuditLogRowsSince ships every endpoint, download rows included", async () => {
    const { db, captured } = capturingDb();
    await getAuditLogRowsSince(db, new Date("2026-01-01T00:00:00Z"));
    const { sql } = renderedWhere(captured.where);
    // No endpoint filter, so `download` and `download_link` rows ship.
    expect(sql).not.toContain("endpoint");
  });
});

describe("audit_log egress projection", () => {
  it("does not ship screened_out_count (an allowlist: new columns stay home)", async () => {
    const { db, captured } = capturingDb();
    await getAuditLogRowsSince(db, null);
    const shipped = Object.keys(captured.columns!);
    expect(shipped).not.toContain("screenedOutCount");
    // The other un-shipped columns stay un-shipped too.
    for (const col of ["questionText", "answerText", "outcome", "errorCode"]) {
      expect(shipped).not.toContain(col);
    }
    expect(shipped).toContain("retrievedCount");
  });
});

describe("logAskEvent outcome columns", () => {
  it.each([
    ["ok", null],
    ["error", "COMPLIANCE_VIOLATION"],
    ["aborted", null],
  ] as const)(
    "writes outcome %s with errorCode %s",
    async (outcome, errorCode) => {
      const inserted: unknown[] = [];
      const db = {
        insert: () => ({
          values: async (v: unknown) => {
            inserted.push(v);
          },
        }),
      } as unknown as Db;
      const row: AskEventRow = {
        principalKind: "scoped",
        principalSources: [],
        principalSubject: null,
        questionHash: "h",
        channel: "web",
        model: null,
        embeddingProvider: "p",
        embeddingModel: "e",
        sourceIds: [],
        chunkIds: [],
        docIds: [],
        retrievedCount: 0,
        endpoint: "ask",
        topScore: null,
        answerId: null,
        questionText: null,
        answerText: null,
        consumerId: null,
        consumerPromptId: null,
        sourcePromptIds: null,
        systemPromptSha256: null,
        outcome,
        errorCode,
        screenedOutCount: null,
      };
      await logAskEvent(db, row);
      expect(inserted[0]).toMatchObject({ channel: "web", outcome, errorCode });
    },
  );
});

describe("logAskEvent screened_out_count", () => {
  it.each([null, 0, 3])("writes screenedOutCount %s as given", async (n) => {
    const inserted: Record<string, unknown>[] = [];
    const db = {
      insert: () => ({
        values: async (v: Record<string, unknown>) => {
          inserted.push(v);
        },
      }),
    } as unknown as Db;
    await logAskEvent(db, {
      principalKind: "admin",
      principalSources: null,
      principalSubject: null,
      questionHash: "h",
      channel: "api",
      model: null,
      embeddingProvider: "p",
      embeddingModel: "e",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "search",
      topScore: null,
      answerId: null,
      questionText: null,
      answerText: null,
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: null,
      systemPromptSha256: null,
      outcome: "ok",
      errorCode: null,
      screenedOutCount: n,
    });
    expect(inserted[0]!.screenedOutCount).toBe(n);
  });
});

describe("logAskEvent knowledge-base prompt provenance", () => {
  const base: AskEventRow = {
    principalKind: "scoped",
    principalSources: [],
    principalSubject: null,
    questionHash: "h",
    channel: "api",
    model: "m",
    embeddingProvider: "p",
    embeddingModel: "e",
    sourceIds: [],
    chunkIds: [],
    docIds: [],
    retrievedCount: 1,
    endpoint: "ask",
    topScore: 1,
    answerId: "a",
    questionText: null,
    answerText: null,
    consumerId: null,
    consumerPromptId: null,
    sourcePromptIds: [],
    systemPromptSha256: "s",
    outcome: "ok",
    errorCode: null,
    screenedOutCount: 0,
  };
  async function written(ids: string[] | null) {
    const inserted: Record<string, unknown>[] = [];
    const db = {
      insert: () => ({
        values: async (v: Record<string, unknown>) => {
          inserted.push(v);
        },
      }),
    } as unknown as Db;
    await logAskEvent(db, { ...base, sourcePromptIds: ids });
    return inserted[0]!;
  }

  it("writes every applied prompt id, in block order", async () => {
    expect(await written(["p2", "p1"])).toMatchObject({
      sourcePromptIds: ["p2", "p1"],
      sourcePromptId: null,
    });
  });

  it("also fills the single-prompt column when exactly one applied", async () => {
    expect(await written(["p1"])).toMatchObject({
      sourcePromptIds: ["p1"],
      sourcePromptId: "p1",
    });
  });

  it("writes null to both when no model was called", async () => {
    expect(await written(null)).toMatchObject({
      sourcePromptIds: null,
      sourcePromptId: null,
    });
  });

  it("ships the id list (provenance, not content)", async () => {
    const { db, captured } = capturingDb();
    await getAuditLogRowsSince(db, null);
    expect(Object.keys(captured.columns!)).toContain("sourcePromptIds");
  });
});
