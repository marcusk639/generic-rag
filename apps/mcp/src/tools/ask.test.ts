import { describe, expect, it, vi } from "vitest";
import type { AuthorizationScope } from "@rag/core";
import type { AuditCaller } from "@rag/services";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CoreDeps } from "@rag/runtime";

const { askQuestionMock } = vi.hoisted(() => ({
  askQuestionMock: vi.fn(),
}));

vi.mock("@rag/services", () => ({
  askQuestion: askQuestionMock,
  GenerationNotConfiguredError: class GenerationNotConfiguredError extends Error {},
}));

import { registerAsk } from "./ask.js";

/**
 * The tool's own behaviour, with the service mocked. The row it causes is pinned
 * through the real service in `audit-row.test.ts`.
 */
function fakeServer() {
  const handlers = new Map<
    string,
    (args: Record<string, unknown>) => Promise<unknown>
  >();
  const server = {
    registerTool: (
      name: string,
      _config: unknown,
      handler: (args: Record<string, unknown>) => Promise<unknown>,
    ) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  return { server, handlers };
}

const SRC_A = "11111111-1111-1111-1111-111111111111";
const ADMIN_SCOPE: AuthorizationScope = {
  enforcedSourceIds: null,
  aclPrincipals: null,
};
const CALLER: AuditCaller = { principal: { kind: "admin" }, channel: "mcp" };

function makeDeps(): CoreDeps {
  return {
    db: {} as CoreDeps["db"],
    embedder: {
      name: "gemini",
      model: "gemini-embedding-001",
    } as CoreDeps["embedder"],
    logger: { error: vi.fn() } as unknown as CoreDeps["logger"],
    config: {
      retrieval: { defaultTopK: 8, maxChunksPerDocument: 3 },
      generation: { model: "gemini-2.0-flash" },
    } as unknown as CoreDeps["config"],
  } as unknown as CoreDeps;
}

function askResultFixture() {
  return {
    answer: "grounded answer [1]",
    citations: [{ index: 1, title: "Doc", documentId: "doc-1" }],
    retrieved: [
      {
        document: { id: "doc-1", sourceId: SRC_A, title: "Doc" },
        chunk: { id: "chunk-1" },
        score: 1,
        denseScore: 0.8,
      },
    ],
    reviewStatus: "pending" as const,
    disclaimer: "Draft — review before use.",
    answerId: "answer-id-fixture-1",
    citationWarnings: [{ kind: "uncited_answer" as const }],
  };
}

describe("ask tool — response", () => {
  it("gives a consuming agent the answerId and citation warnings", async () => {
    askQuestionMock.mockClear();
    askQuestionMock.mockResolvedValue(askResultFixture());
    const { server, handlers } = fakeServer();
    registerAsk(server, makeDeps(), ADMIN_SCOPE, null, CALLER);

    const result = (await handlers.get("ask")!({
      question: "what is our refund policy",
    })) as {
      structuredContent?: { answerId?: string; citationWarnings?: unknown };
    };

    // Needed to reference the answer when submitting feedback.
    expect(result.structuredContent?.answerId).toBe("answer-id-fixture-1");
    // An agent must be able to see that the answer's citations failed to verify.
    expect(result.structuredContent?.citationWarnings).toEqual([
      { kind: "uncited_answer" },
    ]);
  });

  it("returns isError with a hint when generation is not configured", async () => {
    askQuestionMock.mockClear();
    const { GenerationNotConfiguredError } = await import("@rag/services");
    askQuestionMock.mockRejectedValue(new GenerationNotConfiguredError());
    const { server, handlers } = fakeServer();
    registerAsk(server, makeDeps(), ADMIN_SCOPE, null, CALLER);

    const result = (await handlers.get("ask")!({ question: "q" })) as {
      isError?: boolean;
    };

    expect(result.isError).toBe(true);
  });
});

describe("ask tool — data-class label in the Sources footer", () => {
  async function footerFor(citation: Record<string, unknown>) {
    askQuestionMock.mockClear();
    askQuestionMock.mockResolvedValue({
      ...askResultFixture(),
      citations: [citation],
    });
    const { server, handlers } = fakeServer();
    registerAsk(server, makeDeps(), ADMIN_SCOPE, null, CALLER);
    const result = (await handlers.get("ask")!({
      question: "what is our refund policy",
    })) as { content?: Array<{ text?: string }> };
    return result.content?.[0]?.text ?? "";
  }

  it("shows the label name when the cited document has one", async () => {
    const text = await footerFor({
      index: 1,
      title: "Doc",
      documentId: "doc-1",
      sensitivityLabel: "Internal",
    });
    expect(text).toContain("Label: Internal");
  });

  it("shows no class for an untagged document", async () => {
    // An absent class is stricter than A server-side (metadata-policy.ts), so
    // agents must not be told a class the data does not assert.
    const text = await footerFor({
      index: 1,
      title: "Doc",
      documentId: "doc-1",
    });
    expect(text).toContain("[1] Doc");
    expect(text).not.toContain("Class");
  });
});

describe("ask tool — consumer prompts", () => {
  it("asks as the session's consumer, on behalf of the session's caller", async () => {
    askQuestionMock.mockClear();
    askQuestionMock.mockResolvedValue(askResultFixture());
    const { server, handlers } = fakeServer();
    registerAsk(server, makeDeps(), ADMIN_SCOPE, "web", CALLER);

    await handlers.get("ask")!({ question: "q" });

    // The consumer is the argument right after the scope, then the caller.
    expect(askQuestionMock.mock.calls[0]![3]).toBe(ADMIN_SCOPE);
    expect(askQuestionMock.mock.calls[0]![4]).toBe("web");
    expect(askQuestionMock.mock.calls[0]![5]).toBe(CALLER);
  });

  it("the tool input has no consumer field: a caller-supplied one is ignored", async () => {
    askQuestionMock.mockClear();
    askQuestionMock.mockResolvedValue(askResultFixture());
    const { server, handlers } = fakeServer();
    registerAsk(server, makeDeps(), ADMIN_SCOPE, null, CALLER);
    await handlers.get("ask")!({ question: "q", consumerId: "web" });
    expect(askQuestionMock.mock.calls[0]![4]).toBeNull();
  });
});
