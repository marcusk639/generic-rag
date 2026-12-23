import { describe, expect, it, vi } from "vitest";
import type { AuthorizationScope } from "@rag/core";
import type { AuditCaller } from "@rag/services";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CoreDeps } from "@rag/runtime";

const { searchDocumentsMock } = vi.hoisted(() => ({
  searchDocumentsMock: vi.fn(),
}));

vi.mock("@rag/services", () => ({ searchDocuments: searchDocumentsMock }));

import { registerSearchDocuments } from "./search-documents.js";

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
    config: { retrieval: { defaultTopK: 8 } } as unknown as CoreDeps["config"],
  } as unknown as CoreDeps;
}

function resultFixture() {
  return {
    document: { id: "doc-1", sourceId: SRC_A, title: "Doc" },
    chunk: { id: "chunk-1", headingPath: [], page: null },
    text: "some retrieved text",
    score: 1,
    denseScore: 0.8,
  };
}

describe("search_documents tool", () => {
  it("searches within the session's scope, on behalf of its caller, and returns the results", async () => {
    searchDocumentsMock.mockClear();
    const results = [resultFixture()];
    searchDocumentsMock.mockResolvedValue(results);
    const { server, handlers } = fakeServer();
    registerSearchDocuments(server, makeDeps(), ADMIN_SCOPE, CALLER);

    const result = (await handlers.get("search_documents")!({
      query: "refund policy",
    })) as { structuredContent?: { results?: unknown } };

    expect(searchDocumentsMock.mock.calls[0]![3]).toBe(ADMIN_SCOPE);
    expect(searchDocumentsMock.mock.calls[0]![4]).toBe(CALLER);
    expect(result.structuredContent?.results).toEqual(results);
  });
});
