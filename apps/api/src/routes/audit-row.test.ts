import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type {
  AuthorizationScope,
  ComposedSystemPrompt,
  Config,
  RetrievalQuery,
  RetrievalResult,
} from "@rag/core";
import { signInternalScopeToken } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { NATIVE_SYSTEM_PROMPT } from "@rag/rag";
import { EMPTY_ANSWER } from "@rag/services";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";
import type { CoreDeps } from "@rag/runtime";

const { getActiveConsumerPromptMock, getDocumentMock } = vi.hoisted(() => ({
  getActiveConsumerPromptMock: vi.fn(),
  getDocumentMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getActiveConsumerPrompt: getActiveConsumerPromptMock,
  getDocument: getDocumentMock,
  isDocumentServable: async () => true,
  isDocumentReadableBy: async () => true,
}));

/**
 * The COMPLETE row each path writes, pinned with `toEqual` through the real
 * `@rag/services`; only the db, retriever and generator are faked. Failed and
 * aborted rows are pinned at the service, in `packages/services/src/audit.test.ts`.
 */
const SRC_A = "11111111-1111-1111-1111-111111111111";
const ADMIN_TOKEN = "admin-token-aaaaaaaa";
const INTERNAL_SCOPE_SECRET =
  "audit-row-test-internal-scope-secret-32bytes+xxxxxxxxxxxxxxxxxxxx";

const SRC_B = "22222222-2222-2222-2222-222222222222";
const SCOPED_TOKEN = "scoped-token-cccccccc";
const DENY_ALL_TOKEN = "deny-all-token-dddddddd";
const CONSUMER_TOKEN = "consumer-token-eeeeeeee";
const SUBJECT = "aad-oid-complete-row";
const GENERATION_MODEL = "test-generation-model";
const QUESTION = "what is our refund policy";
const ANSWER = "Grounded answer [1].";

type Policy = "none" | "full";
const POLICIES: Policy[] = ["none", "full"];
const ASK_PATHS = ["/ask", "/ask/stream"] as const;

const passage = (
  chunk: string,
  doc: string,
  sourceId: string,
  score: number,
  denseScore: number,
) =>
  ({
    text: `text ${chunk}`,
    score,
    denseScore,
    sparseScore: 0,
    document: { id: doc, title: doc, sourceId, metadata: {} },
    chunk: { id: chunk, ordinal: 0, headingPath: [] },
  }) as unknown as RetrievalResult;

// Two passages share a document and three share a source, so the ids' dedupe
// is pinned; the top `score` is normalized to 1, so `topScore` must be dense.
const ROW_CORPUS = [
  passage("c1", "d1", SRC_A, 1, 0.91),
  passage("c2", "d1", SRC_A, 0.8, 0.42),
  passage("c3", "d2", SRC_A, 0.6, 0.37),
  passage("c4", "d3", SRC_B, 0.4, 0.3),
];

const ALL_RETRIEVED = {
  sourceIds: [SRC_A, SRC_B],
  chunkIds: ["c1", "c2", "c3", "c4"],
  docIds: ["d1", "d2", "d3"],
  retrievedCount: 4,
  topScore: 0.91,
};
const SRC_A_RETRIEVED = {
  sourceIds: [SRC_A],
  chunkIds: ["c1", "c2", "c3"],
  docIds: ["d1", "d2"],
  retrievedCount: 3,
  topScore: 0.91,
};
const NOTHING_RETRIEVED = {
  sourceIds: [],
  chunkIds: [],
  docIds: [],
  retrievedCount: 0,
  topScore: null,
};
const NO_PROVENANCE = {
  consumerId: null,
  consumerPromptId: null,
  sourcePromptId: null,
  sourcePromptIds: null,
  systemPromptSha256: null,
};
const ADMIN_IDENTITY = {
  principalKind: "admin",
  principalSources: null,
  principalSubject: null,
};

const CALLERS = [
  {
    name: "admin",
    credential: async () => ADMIN_TOKEN,
    identity: ADMIN_IDENTITY,
    retrieved: ALL_RETRIEVED,
  },
  {
    name: "scoped static token (no subject)",
    credential: async () => SCOPED_TOKEN,
    identity: {
      principalKind: "scoped",
      principalSources: [SRC_A],
      principalSubject: null,
    },
    retrieved: SRC_A_RETRIEVED,
  },
  {
    name: "scope-assertion JWT (subject)",
    credential: () =>
      signInternalScopeToken(
        { sub: SUBJECT, allowedSourceIds: [SRC_A] },
        INTERNAL_SCOPE_SECRET,
      ),
    identity: {
      principalKind: "scoped",
      principalSources: [SRC_A],
      principalSubject: SUBJECT,
    },
    retrieved: SRC_A_RETRIEVED,
  },
];

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Fields every row shares whatever the path, caller or policy. */
const baseRow = {
  questionHash: sha256(QUESTION),
  channel: "api",
  embeddingProvider: "test-embedding-provider",
  embeddingModel: "test-embedding-model",
  outcome: "ok",
  errorCode: null,
  // Screening ran on every path pinned here and removed nothing; empty
  // retrieval records 0 too (it ran over no passages).
  screenedOutCount: 0,
};

async function harness(
  policy: Policy,
  { corpus = ROW_CORPUS, withGenerator = true } = {},
) {
  const rows: NewAuditLog[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewAuditLog) => {
        rows.push(row);
        return Promise.resolve();
      },
    }),
  };
  const prompts: ComposedSystemPrompt[] = [];
  const generator = {
    screen: async (_q: string, context: RetrievalResult[]) => context,
    answer: async (
      _q: string,
      _c: RetrievalResult[],
      prompt: ComposedSystemPrompt,
    ) => {
      prompts.push(prompt);
      return { answer: ANSWER, citations: [] };
    },
    answerStream: async function* (
      _q: string,
      _c: RetrievalResult[],
      prompt: ComposedSystemPrompt,
    ) {
      prompts.push(prompt);
      yield "Grounded ";
      yield "answer [1].";
    },
  };
  const retriever = {
    search: async (_q: RetrievalQuery, scope: AuthorizationScope) => {
      const allowed = scope.enforcedSourceIds;
      return allowed === null
        ? corpus
        : corpus.filter((r) => allowed.includes(r.document.sourceId));
    },
  };
  const deps = {
    db,
    queue: {},
    retriever,
    embedder: {
      name: "test-embedding-provider",
      model: "test-embedding-model",
    },
    generator: withGenerator ? generator : null,
    logger: pino({ level: "silent" }),
    close: async () => {},
    auditLogContent: policy,
    generationModel: withGenerator ? GENERATION_MODEL : null,
    protectedTermHasher: null,
    neverAllowLabels: [],
    objectStore: {
      location: "fake://test",
      get: async () => ({ body: Readable.from([Buffer.from("file-bytes")]) }),
    },
  } as unknown as CoreDeps;
  const app = await buildServer({
    config: {
      api: {
        tokens: [ADMIN_TOKEN],
        principals: [
          { token: SCOPED_TOKEN, allowedSourceIds: [SRC_A] },
          { token: DENY_ALL_TOKEN, allowedSourceIds: [] },
          {
            token: CONSUMER_TOKEN,
            allowedSourceIds: [],
            isAdmin: true,
            consumerId: "web",
          },
        ],
      },
      auth: {
        provider: "composite",
        internalScopeSecrets: [INTERNAL_SCOPE_SECRET],
      },
      retrieval: { defaultTopK: 8 },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await app.ready();
  return { app, rows, prompts };
}

const post = (
  app: FastifyInstance,
  url: string,
  credential: string,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${credential}`, ...headers },
    payload: url === "/search" ? { query: QUESTION } : { question: QUESTION },
  });

/** The answerId the client received, from either `ask` response shape. */
function answerIdFrom(res: { body: string }): string {
  const done = /event: done\ndata: (.*)\n/.exec(res.body);
  const body = JSON.parse(done ? done[1]! : res.body) as { answerId: string };
  return body.answerId;
}

const retainedText = (policy: Policy, answer: string | null) =>
  policy === "full"
    ? { questionText: QUESTION, answerText: answer }
    : { questionText: null, answerText: null };

beforeEach(() => {
  getActiveConsumerPromptMock.mockReset();
  getActiveConsumerPromptMock.mockResolvedValue({
    id: "prompt-row-web",
    consumerId: "web",
    promptName: "generation-system",
    mode: "combine",
    content: "Answer cheerfully.",
  });
});

describe.each(POLICIES)("AUDIT_LOG_CONTENT=%s", (policy) => {
  describe.each(CALLERS)("$name", ({ credential, identity, retrieved }) => {
    it.each(ASK_PATHS)("POST %s", async (url) => {
      const { app, rows } = await harness(policy);
      try {
        const res = await post(app, url, await credential());
        expect(res.statusCode).toBe(200);
        expect(rows).toEqual([
          {
            ...baseRow,
            ...identity,
            ...retrieved,
            endpoint: "ask",
            model: GENERATION_MODEL,
            answerId: answerIdFrom(res),
            ...retainedText(policy, ANSWER),
            consumerId: null,
            consumerPromptId: null,
            sourcePromptId: null,
            sourcePromptIds: [],
            systemPromptSha256: NATIVE_SYSTEM_PROMPT.sha256,
          },
        ]);
      } finally {
        await app.close();
      }
    });

    it("POST /search", async () => {
      const { app, rows } = await harness(policy);
      try {
        const res = await post(app, "/search", await credential());
        expect(res.statusCode).toBe(200);
        expect(rows).toEqual([
          {
            ...baseRow,
            ...identity,
            ...retrieved,
            endpoint: "search",
            model: null,
            answerId: null,
            ...retainedText(policy, null),
            ...NO_PROVENANCE,
          },
        ]);
      } finally {
        await app.close();
      }
    });
  });

  // No model is called, yet `model` is still set and the fixed answer still
  // counts as the answer. The stream has to reproduce both on its own.
  describe.each(ASK_PATHS)("POST %s with empty retrieval", (url) => {
    it.each([
      [
        "an admin over an empty corpus",
        ADMIN_TOKEN,
        ADMIN_IDENTITY,
        { corpus: [] as RetrievalResult[] },
      ],
      [
        "a deny-all scoped principal",
        DENY_ALL_TOKEN,
        {
          principalKind: "scoped",
          principalSources: [],
          principalSubject: null,
        },
        {},
      ],
    ])("%s", async (_label, token, identity, options) => {
      const { app, rows } = await harness(policy, options);
      try {
        const res = await post(app, url, token);
        expect(res.statusCode).toBe(200);
        expect(rows).toEqual([
          {
            ...baseRow,
            ...identity,
            ...NOTHING_RETRIEVED,
            endpoint: "ask",
            model: GENERATION_MODEL,
            answerId: answerIdFrom(res),
            ...retainedText(policy, EMPTY_ANSWER),
            ...NO_PROVENANCE,
          },
        ]);
      } finally {
        await app.close();
      }
    });
  });
});

describe.each(ASK_PATHS)("POST %s as a consumer", (url) => {
  it("records the consumer prompt the answer actually used", async () => {
    const { app, rows, prompts } = await harness("none");
    try {
      const res = await post(app, url, CONSUMER_TOKEN);
      expect(res.statusCode).toBe(200);
      expect(prompts[0]!.sha256).not.toBe(NATIVE_SYSTEM_PROMPT.sha256);
      expect(rows).toEqual([
        {
          ...baseRow,
          ...ADMIN_IDENTITY,
          ...ALL_RETRIEVED,
          endpoint: "ask",
          model: GENERATION_MODEL,
          answerId: answerIdFrom(res),
          ...retainedText("none", ANSWER),
          consumerId: "web",
          consumerPromptId: "prompt-row-web",
          sourcePromptId: null,
          sourcePromptIds: [],
          systemPromptSha256: prompts[0]!.sha256,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("attributes nothing when no model was called, even for a consumer", async () => {
    const { app, rows } = await harness("none", { corpus: [] });
    try {
      await post(app, url, CONSUMER_TOKEN);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject(NO_PROVENANCE);
    } finally {
      await app.close();
    }
  });
});

describe("with no generator configured", () => {
  it.each(ASK_PATHS)("POST %s answers 503 and writes no row", async (url) => {
    const { app, rows } = await harness("full", { withGenerator: false });
    try {
      const res = await post(app, url, ADMIN_TOKEN);
      expect(res.statusCode).toBe(503);
      expect(rows).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("POST /search still writes its row", async () => {
    const { app, rows } = await harness("none", { withGenerator: false });
    try {
      const res = await post(app, "/search", ADMIN_TOKEN);
      expect(res.statusCode).toBe(200);
      expect(rows).toEqual([
        {
          ...baseRow,
          ...ADMIN_IDENTITY,
          ...ALL_RETRIEVED,
          endpoint: "search",
          model: null,
          answerId: null,
          ...retainedText("none", null),
          ...NO_PROVENANCE,
        },
      ]);
    } finally {
      await app.close();
    }
  });
});

describe("X-RAG-Channel", () => {
  it.each([
    ["/ask/stream", "teams", "teams"],
    // A spoof: `mcp` is only ever written by the MCP app itself.
    ["/ask/stream", "mcp", "api"],
    ["/search", "mcp", "api"],
    ["/search", "teams", "teams"],
    ["/search", "web", "web"],
    ["/ask", "web", "web"],
    ["/ask/stream", "web", "web"],
  ])("POST %s with %s records %s", async (url, header, channel) => {
    const { app, rows } = await harness("none");
    try {
      await post(app, url, ADMIN_TOKEN, { "x-rag-channel": header });
      expect(rows.map((r) => r.channel)).toEqual([channel]);
    } finally {
      await app.close();
    }
  });
});

describe("GET /documents/:id/download", () => {
  const DOC_ID = "33333333-3333-3333-3333-333333333333";

  it("writes a complete `download` row on the channel X-RAG-Channel names", async () => {
    getDocumentMock.mockResolvedValue({
      id: DOC_ID,
      sourceId: SRC_A,
      title: "Refund policy.pdf",
      mimeType: "application/pdf",
      storageKey: `sources/${SRC_A}/abc`,
      originalSizeBytes: 10,
      metadata: {},
    });
    const { app, rows } = await harness("full");
    try {
      const res = await app.inject({
        method: "GET",
        url: `/documents/${DOC_ID}/download`,
        headers: {
          authorization: `Bearer ${ADMIN_TOKEN}`,
          "x-rag-channel": "web",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("file-bytes");
      expect(rows).toEqual([
        {
          ...ADMIN_IDENTITY,
          questionHash: "none",
          channel: "web",
          model: null,
          embeddingProvider: null,
          embeddingModel: null,
          sourceIds: [SRC_A],
          chunkIds: [],
          docIds: [DOC_ID],
          retrievedCount: 1,
          endpoint: "download",
          topScore: null,
          answerId: null,
          questionText: null,
          answerText: null,
          ...NO_PROVENANCE,
          outcome: "ok",
          errorCode: null,
          screenedOutCount: null,
        },
      ]);
    } finally {
      await app.close();
    }
  });
});
