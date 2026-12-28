import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  AuthorizationScope,
  ComposedSystemPrompt,
  Principal,
  RetrievalQuery,
  RetrievalResult,
} from "@rag/core";
import { DENY_ALL_SCOPE, principalToScope } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { NATIVE_SYSTEM_PROMPT } from "@rag/rag";
import { EMPTY_ANSWER } from "@rag/services";
import type { CoreDeps } from "@rag/runtime";

const { getActiveConsumerPromptMock } = vi.hoisted(() => ({
  getActiveConsumerPromptMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getActiveConsumerPrompt: getActiveConsumerPromptMock,
}));

import { registerAsk } from "./ask.js";
import { registerSearchDocuments } from "./search-documents.js";

/**
 * The COMPLETE row each tool writes, pinned with `toEqual` through the real
 * `@rag/services`; only the db, retriever and generator are faked. Failed and
 * aborted rows are pinned at the service, in `packages/services/src/audit.test.ts`.
 */
const SRC_A = "11111111-1111-1111-1111-111111111111";
const SRC_B = "22222222-2222-2222-2222-222222222222";
const GENERATION_MODEL = "test-generation-model";
const QUESTION = "what is our refund policy";
const ANSWER = "Grounded answer [1].";

type Policy = "none" | "full";
const POLICIES: Policy[] = ["none", "full"];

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

// Two passages share a document and three share a source, so the ids' dedupe is
// pinned; the top `score` is normalized to 1, so `topScore` must be dense.
const CORPUS = [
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

const ADMIN: Principal = { kind: "admin" };
const SCOPED: Principal = { kind: "scoped", allowedSourceIds: [SRC_A] };
const SCOPED_WITH_SUBJECT: Principal = {
  kind: "scoped",
  allowedSourceIds: [SRC_A],
  subject: "aad-oid-complete-row",
};

const SESSIONS = [
  {
    name: "admin",
    principal: ADMIN,
    identity: ADMIN_IDENTITY,
    retrieved: ALL_RETRIEVED,
  },
  {
    name: "scoped (no subject)",
    principal: SCOPED,
    identity: {
      principalKind: "scoped",
      principalSources: [SRC_A],
      principalSubject: null,
    },
    retrieved: SRC_A_RETRIEVED,
  },
  {
    name: "scoped (subject)",
    principal: SCOPED_WITH_SUBJECT,
    identity: {
      principalKind: "scoped",
      principalSources: [SRC_A],
      principalSubject: "aad-oid-complete-row",
    },
    retrieved: SRC_A_RETRIEVED,
  },
];

const sessionScope = (principal: Principal | null): AuthorizationScope =>
  principal ? principalToScope(principal) : DENY_ALL_SCOPE;

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Fields every row shares whatever the tool, session or policy. */
const baseRow = {
  questionHash: sha256(QUESTION),
  channel: "mcp",
  embeddingProvider: "test-embedding-provider",
  embeddingModel: "test-embedding-model",
  outcome: "ok",
  errorCode: null,
  // Screening ran on every path pinned here and removed nothing; empty
  // retrieval records 0 too (it ran over no passages).
  screenedOutCount: 0,
};

const retainedText = (policy: Policy, answer: string | null) =>
  policy === "full"
    ? { questionText: QUESTION, answerText: answer }
    : { questionText: null, answerText: null };

function harness(
  policy: Policy,
  { corpus = CORPUS, withGenerator = true } = {},
) {
  const rows: NewAuditLog[] = [];
  const prompts: ComposedSystemPrompt[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewAuditLog) => {
        rows.push(row);
        return Promise.resolve();
      },
    }),
  };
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
    retriever,
    embedder: {
      name: "test-embedding-provider",
      model: "test-embedding-model",
    },
    generator: withGenerator ? generator : null,
    logger: pino({ level: "silent" }),
    auditLogContent: policy,
    generationModel: withGenerator ? GENERATION_MODEL : null,
    protectedTermHasher: null,
    config: { retrieval: { defaultTopK: 8 } },
  } as unknown as CoreDeps;
  return { deps, rows, prompts };
}

type ToolResult = {
  isError?: boolean;
  structuredContent?: { answerId?: string };
};

/** Run one tool's real handler, captured from `registerTool`. */
function tool(
  register: (server: McpServer) => void,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const handlers = new Map<
    string,
    (a: Record<string, unknown>) => Promise<ToolResult>
  >();
  register({
    registerTool: (
      toolName: string,
      _config: unknown,
      handler: (a: Record<string, unknown>) => Promise<ToolResult>,
    ) => {
      handlers.set(toolName, handler);
    },
  } as unknown as McpServer);
  return handlers.get(name)!(args);
}

const ask = (
  deps: CoreDeps,
  principal: Principal | null,
  consumerId: string | null = null,
) =>
  tool(
    (s) =>
      registerAsk(s, deps, sessionScope(principal), consumerId, {
        principal,
        channel: "mcp",
      }),
    "ask",
    { question: QUESTION },
  );

const search = (deps: CoreDeps, principal: Principal | null) =>
  tool(
    (s) =>
      registerSearchDocuments(s, deps, sessionScope(principal), {
        principal,
        channel: "mcp",
      }),
    "search_documents",
    { query: QUESTION },
  );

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

describe.each(POLICIES)("audit_log complete rows, content=%s", (policy) => {
  describe.each(SESSIONS)("$name", ({ principal, identity, retrieved }) => {
    it("ask", async () => {
      const { deps, rows } = harness(policy);
      const result = await ask(deps, principal);
      expect(result.isError).toBeUndefined();
      expect(rows).toEqual([
        {
          ...baseRow,
          ...identity,
          ...retrieved,
          endpoint: "ask",
          model: GENERATION_MODEL,
          answerId: result.structuredContent?.answerId,
          ...retainedText(policy, ANSWER),
          consumerId: null,
          consumerPromptId: null,
          sourcePromptId: null,
          sourcePromptIds: [],
          systemPromptSha256: NATIVE_SYSTEM_PROMPT.sha256,
        },
      ]);
    });

    it("search_documents", async () => {
      const { deps, rows } = harness(policy);
      const result = await search(deps, principal);
      expect(result.isError).toBeUndefined();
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
    });
  });

  // No model is called, yet `model` is still set and the fixed answer still
  // counts as the answer.
  describe("ask with empty retrieval", () => {
    it.each([
      [
        "an admin over an empty corpus",
        ADMIN,
        ADMIN_IDENTITY,
        { corpus: [] as RetrievalResult[] },
      ],
      [
        "the deny-all session",
        null,
        {
          principalKind: "scoped",
          principalSources: [],
          principalSubject: null,
        },
        {},
      ],
    ])("%s", async (_label, principal, identity, options) => {
      const { deps, rows } = harness(policy, options);
      const result = await ask(deps, principal);
      expect(rows).toEqual([
        {
          ...baseRow,
          ...identity,
          ...NOTHING_RETRIEVED,
          endpoint: "ask",
          model: GENERATION_MODEL,
          answerId: result.structuredContent?.answerId,
          ...retainedText(policy, EMPTY_ANSWER),
          ...NO_PROVENANCE,
        },
      ]);
    });
  });
});

describe("audit_log rows for a consumer session", () => {
  it("records the consumer prompt the answer actually used", async () => {
    const { deps, rows, prompts } = harness("none");
    const result = await ask(deps, ADMIN, "web");
    expect(prompts[0]!.sha256).not.toBe(NATIVE_SYSTEM_PROMPT.sha256);
    expect(rows).toEqual([
      {
        ...baseRow,
        ...ADMIN_IDENTITY,
        ...ALL_RETRIEVED,
        endpoint: "ask",
        model: GENERATION_MODEL,
        answerId: result.structuredContent?.answerId,
        ...retainedText("none", ANSWER),
        consumerId: "web",
        consumerPromptId: "prompt-row-web",
        sourcePromptId: null,
        sourcePromptIds: [],
        systemPromptSha256: prompts[0]!.sha256,
      },
    ]);
  });

  it("attributes nothing when no model was called, even for a consumer", async () => {
    const { deps, rows } = harness("none", { corpus: [] });
    await ask(deps, ADMIN, "web");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject(NO_PROVENANCE);
  });
});

describe("audit_log rows with no generator configured", () => {
  it("ask returns isError and writes no row", async () => {
    const { deps, rows } = harness("full", { withGenerator: false });
    const result = await ask(deps, ADMIN);
    expect(result.isError).toBe(true);
    expect(rows).toEqual([]);
  });

  it("search_documents still writes its row", async () => {
    const { deps, rows } = harness("none", { withGenerator: false });
    await search(deps, ADMIN);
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
  });
});
