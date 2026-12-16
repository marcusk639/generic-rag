import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditLog,
  getAuditLogRowsSince,
  type AuditLog,
  type Db,
} from "@rag/db";
import {
  ComplianceError,
  signInternalScopeToken,
  type Config,
  type RetrievalResult,
} from "@rag/core";
import type { Generator } from "@rag/rag";
import { FakeConnector, FakeGenerator, plainTextDoc } from "@rag/test-fixtures";
import { TEST_INTERNAL_SCOPE_SECRET } from "../env.js";
import { buildTestApi } from "../helpers/api.js";
import { createCustomSource, openTestDb } from "../helpers/db.js";
import { runOneIngestion } from "../helpers/ingestion.js";
import { buildTestMcp } from "../helpers/mcp.js";

/**
 * The row the API writes against the row MCP writes, for the same question from
 * the same principal, on real Postgres. Both now go through one writer in
 * `@rag/services`, and these specs fail if a transport ever drifts from it.
 *
 * Also the failure paths through real requests: a refused question must leave
 * neither its text nor a reversible hash, whatever AUDIT_LOG_CONTENT says.
 */

/** The SSA-voided specimen SSN, which the real content screen refuses. */
const SSN = "078-05-1120";
const MODEL = "fake-generation-model";

const retainEverything = (c: Config): Config => ({
  ...c,
  auditLogContent: "full",
  generation: { model: MODEL } as Config["generation"],
});

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Fire-and-forget writes land after the response, so poll for the rows. */
async function waitForRows(
  query: () => Promise<AuditLog[]>,
  count: number,
): Promise<AuditLog[]> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const rows = await query();
    if (rows.length >= count) return rows;
    if (Date.now() > deadline) {
      throw new Error(`expected ${count} audit rows, found ${rows.length}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A row without the fields that legitimately differ between two requests. */
function comparable(row: AuditLog) {
  const { id: _id, createdAt: _at, answerId: _a, channel: _c, ...rest } = row;
  return rest;
}

/** Answers normally, but refuses a question carrying the specimen SSN. */
class ScreeningGenerator extends FakeGenerator {
  override async screen(question: string, context: RetrievalResult[]) {
    if (question.includes(SSN)) {
      throw new ComplianceError(`Sensitive data detected in: ${question}`);
    }
    return context;
  }
}

/** Fails the moment it is handed passages: the provider is unreachable. */
class FailingGenerator extends FakeGenerator {
  override async answer(): Promise<never> {
    throw new Error("provider unreachable: secret-detail");
  }
  override async *answerStream(): AsyncIterable<string> {
    throw new Error("provider unreachable: secret-detail");
  }
}

/** Keeps generating until its consumer stops pulling, as a real model would. */
class EndlessGenerator extends FakeGenerator {
  released = false;
  override async *answerStream(): AsyncIterable<string> {
    try {
      for (let i = 0; i < 400; i += 1) {
        yield `partial-answer-${i} `;
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      this.released = true;
    }
  }
}

describe("E2E: audit_log rows across transports", () => {
  let db: Db;
  let close: () => Promise<void>;
  let sourceId: string;

  beforeAll(async () => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
    sourceId = await createCustomSource(db, `audit-transports-${randomUUID()}`);
    await runOneIngestion(
      db,
      sourceId,
      new FakeConnector([
        plainTextDoc({
          externalId: "audit-transports-doc",
          title: "Refund policy",
          text: "Refunds are issued within thirty days of purchase.",
        }),
      ]),
    );
  });

  afterAll(async () => {
    await close();
  });

  /** One subject per test, so a test's rows can be found whatever their hash. */
  async function scopedUser() {
    const subject = `aad-oid-${randomUUID()}`;
    const token = await signInternalScopeToken(
      { sub: subject, allowedSourceIds: [sourceId] },
      TEST_INTERNAL_SCOPE_SECRET,
    );
    const rows = (count: number) =>
      waitForRows(
        () =>
          db
            .select()
            .from(auditLog)
            .where(eq(auditLog.principalSubject, subject)),
        count,
      );
    return { subject, token, rows };
  }

  async function bothTransports(
    token: string,
    generator: Generator | null,
    use: (
      api: Awaited<ReturnType<typeof buildTestApi>>,
      mcp: Awaited<ReturnType<typeof buildTestMcp>>,
    ) => Promise<void>,
  ) {
    const api = await buildTestApi({
      db,
      generator,
      configure: retainEverything,
    });
    const mcp = await buildTestMcp({
      db,
      generator,
      configure: retainEverything,
      authorization: `Bearer ${token}`,
    });
    try {
      await use(api, mcp);
    } finally {
      await mcp.close();
      await api.close();
    }
  }

  const byChannel = (rows: AuditLog[], channel: string) => {
    const row = rows.find((r) => r.channel === channel);
    expect(row, `no ${channel} row`).toBeDefined();
    return row!;
  };

  describe("parity", () => {
    it("ask: the API and MCP write the same row for the same question", async () => {
      const { subject, token, rows } = await scopedUser();
      const question = `what is the refund policy? ${randomUUID()}`;
      await bothTransports(
        token,
        new FakeGenerator(),
        async (api, { client }) => {
          const res = await api.inject({
            method: "POST",
            url: "/ask",
            headers: { authorization: `Bearer ${token}` },
            payload: { question },
          });
          expect(res.statusCode).toBe(200);
          const tool = await client.callTool({
            name: "ask",
            arguments: { question },
          });
          expect(tool.isError).toBeFalsy();
        },
      );

      const written = await rows(2);
      expect(written).toHaveLength(2);
      const fromApi = byChannel(written, "api");
      const fromMcp = byChannel(written, "mcp");
      expect(comparable(fromMcp)).toEqual(comparable(fromApi));
      // Equal because both are right, not because both are empty.
      expect(fromApi).toMatchObject({
        principalKind: "scoped",
        principalSources: [sourceId],
        principalSubject: subject,
        questionHash: sha256(question),
        questionText: question,
        endpoint: "ask",
        model: MODEL,
        sourceIds: [sourceId],
        outcome: "ok",
        errorCode: null,
        screenedOutCount: 0,
      });
      expect(fromApi.retrievedCount).toBeGreaterThan(0);
      expect(fromApi.answerText).toEqual(expect.any(String));
      expect(fromApi.systemPromptSha256).toEqual(expect.any(String));
      expect(fromApi.answerId).toEqual(expect.any(String));
      expect(fromMcp.answerId).toEqual(expect.any(String));
    });

    it("search: the API and MCP write the same row for the same query", async () => {
      const { subject, token, rows } = await scopedUser();
      const query = `refund policy ${randomUUID()}`;
      await bothTransports(
        token,
        new FakeGenerator(),
        async (api, { client }) => {
          const res = await api.inject({
            method: "POST",
            url: "/search",
            headers: { authorization: `Bearer ${token}` },
            payload: { query },
          });
          expect(res.statusCode).toBe(200);
          const tool = await client.callTool({
            name: "search_documents",
            arguments: { query },
          });
          expect(tool.isError).toBeFalsy();
        },
      );

      const written = await rows(2);
      expect(written).toHaveLength(2);
      const fromApi = byChannel(written, "api");
      const fromMcp = byChannel(written, "mcp");
      expect(comparable(fromMcp)).toEqual(comparable(fromApi));
      expect(fromMcp.answerId).toBeNull();
      expect(fromApi).toMatchObject({
        principalSubject: subject,
        questionHash: sha256(query),
        questionText: query,
        answerText: null,
        endpoint: "search",
        model: null,
        outcome: "ok",
        screenedOutCount: 0,
      });
      expect(fromApi.retrievedCount).toBeGreaterThan(0);
    });
  });

  describe("refused questions leave no trace of the text", () => {
    function expectRefused(row: AuditLog, question: string) {
      expect(row).toMatchObject({
        questionHash: "refused",
        outcome: "error",
        errorCode: "COMPLIANCE_VIOLATION",
        questionText: null,
        answerText: null,
        answerId: null,
        retrievedCount: 0,
        chunkIds: [],
        // Refused before retrieval: passage screening never ran.
        screenedOutCount: null,
      });
      const stored = JSON.stringify(row);
      expect(stored).not.toContain(SSN);
      expect(stored).not.toContain(sha256(question));
    }

    it("ask, on both transports, under AUDIT_LOG_CONTENT=full", async () => {
      const { token, rows } = await scopedUser();
      const question = `what does ${SSN} owe? ${randomUUID()}`;
      await bothTransports(
        token,
        new ScreeningGenerator(),
        async (api, { client }) => {
          const res = await api.inject({
            method: "POST",
            url: "/ask",
            headers: { authorization: `Bearer ${token}` },
            payload: { question },
          });
          expect(res.statusCode).toBeGreaterThanOrEqual(400);
          const tool = await client.callTool({
            name: "ask",
            arguments: { question },
          });
          expect(tool.isError).toBe(true);
        },
      );

      const written = await rows(2);
      expect(written).toHaveLength(2);
      expectRefused(byChannel(written, "api"), question);
      expectRefused(byChannel(written, "mcp"), question);
      expect(comparable(byChannel(written, "mcp"))).toEqual(
        comparable(byChannel(written, "api")),
      );
    });

    it("search, on both transports, through the real content screen", async () => {
      const { subject, token, rows } = await scopedUser();
      const query = `client ${SSN} ${randomUUID()}`;
      const since = new Date(Date.now() - 60_000);
      await bothTransports(token, null, async (api, { client }) => {
        const res = await api.inject({
          method: "POST",
          url: "/search",
          headers: { authorization: `Bearer ${token}` },
          payload: { query },
        });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        const tool = await client.callTool({
          name: "search_documents",
          arguments: { query },
        });
        expect(tool.isError).toBe(true);
      });

      const written = await rows(2);
      expect(written).toHaveLength(2);
      expectRefused(byChannel(written, "api"), query);
      expectRefused(byChannel(written, "mcp"), query);

      // Decision A: a refused request never reaches the third-party sink.
      const shipped = await getAuditLogRowsSince(db, since);
      expect(shipped.filter((r) => r.principalSubject === subject)).toEqual([]);
    });
  });

  describe("generation failures keep what the generator was handed", () => {
    function expectFailed(row: AuditLog, question: string) {
      expect(row).toMatchObject({
        questionHash: sha256(question),
        outcome: "error",
        errorCode: "INTERNAL_ERROR",
        questionText: null,
        answerText: null,
        answerId: null,
        sourceIds: [sourceId],
        model: MODEL,
        // Screening ran (and removed nothing) before generation failed.
        screenedOutCount: 0,
      });
      expect(row.retrievedCount).toBeGreaterThan(0);
      expect(row.systemPromptSha256).toEqual(expect.any(String));
      expect(JSON.stringify(row)).not.toContain("secret-detail");
    }

    it("ask, on both transports", async () => {
      const { token, rows } = await scopedUser();
      const question = `what is the refund policy? ${randomUUID()}`;
      await bothTransports(
        token,
        new FailingGenerator(),
        async (api, { client }) => {
          const res = await api.inject({
            method: "POST",
            url: "/ask",
            headers: { authorization: `Bearer ${token}` },
            payload: { question },
          });
          expect(res.statusCode).toBe(500);
          const tool = await client.callTool({
            name: "ask",
            arguments: { question },
          });
          expect(tool.isError).toBe(true);
        },
      );

      const written = await rows(2);
      expect(written).toHaveLength(2);
      expectFailed(byChannel(written, "api"), question);
      expectFailed(byChannel(written, "mcp"), question);
      expect(comparable(byChannel(written, "mcp"))).toEqual(
        comparable(byChannel(written, "api")),
      );
    });

    it("POST /ask/stream, after its 200 is committed", async () => {
      const { token, rows } = await scopedUser();
      const question = `what is the refund policy? ${randomUUID()}`;
      const api = await buildTestApi({
        db,
        generator: new FailingGenerator(),
        configure: retainEverything,
      });
      try {
        const res = await api.inject({
          method: "POST",
          url: "/ask/stream",
          headers: { authorization: `Bearer ${token}` },
          payload: { question },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain("event: error");
        expect(res.body).not.toContain("secret-detail");
      } finally {
        await api.close();
      }
      const written = await rows(1);
      expect(written).toHaveLength(1);
      expectFailed(written[0]!, question);
    });
  });

  it("a client that disconnects mid-stream, on a real socket, leaves an aborted row", async () => {
    const { token, rows } = await scopedUser();
    const question = `what is the refund policy? ${randomUUID()}`;
    const generator = new EndlessGenerator();
    const api = await buildTestApi({
      db,
      generator,
      configure: retainEverything,
    });
    try {
      const address = await api.app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new AbortController();
      const res = await fetch(`${address}/ask/stream`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-rag-channel": "web",
        },
        body: JSON.stringify({ question }),
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      // The first token has reached the client, so the passages reached the model.
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("partial-answer");
      controller.abort();

      const [row] = await rows(1);
      expect(row).toMatchObject({
        outcome: "aborted",
        errorCode: null,
        screenedOutCount: 0,
        channel: "web",
        questionHash: sha256(question),
        questionText: null,
        answerText: null,
        answerId: null,
        sourceIds: [sourceId],
      });
      expect(row!.retrievedCount).toBeGreaterThan(0);
      expect(JSON.stringify(row)).not.toContain("partial-answer");
      // Stopping the row is not enough: the model has to stop generating too.
      expect(generator.released).toBe(true);
    } finally {
      await api.close();
    }
  });

  it("the API records nothing when generation is not configured", async () => {
    const { token } = await scopedUser();
    const question = `what is the refund policy? ${randomUUID()}`;
    const api = await buildTestApi({ db, generator: null });
    try {
      const res = await api.inject({
        method: "POST",
        url: "/ask",
        headers: { authorization: `Bearer ${token}` },
        payload: { question },
      });
      expect(res.statusCode).toBe(503);
    } finally {
      await api.close();
    }
    const found = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.questionHash, sha256(question)),
          eq(auditLog.endpoint, "ask"),
        ),
      );
    expect(found).toEqual([]);
  });
});
