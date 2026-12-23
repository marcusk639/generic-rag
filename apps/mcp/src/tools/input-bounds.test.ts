import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MAX_HISTORY_TURNS,
  MAX_SOURCE_IDS,
  type AuthorizationScope,
} from "@rag/core";
import type { AuditCaller } from "@rag/services";
import type { CoreDeps } from "@rag/runtime";

const { searchDocumentsMock, askQuestionMock } = vi.hoisted(() => ({
  searchDocumentsMock: vi.fn(async () => []),
  askQuestionMock: vi.fn(),
}));

vi.mock("@rag/services", () => ({
  searchDocuments: searchDocumentsMock,
  askQuestion: askQuestionMock,
  GenerationNotConfiguredError: class GenerationNotConfiguredError extends Error {},
}));

import { registerAsk } from "./ask.js";
import { registerSearchDocuments } from "./search-documents.js";

/**
 * The request-size bounds (GHSA-mrhx-c7xc-m3w5 mitigation) must survive the
 * SDK's zod -> JSON-schema conversion, which is what an MCP client sees, and
 * must reject an oversized call before any service runs. A real McpServer and
 * Client over the in-memory transport, so the SDK conversion is exercised.
 */
const ADMIN_SCOPE: AuthorizationScope = {
  enforcedSourceIds: null,
  aclPrincipals: null,
};
const UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const deps = {
  db: {} as CoreDeps["db"],
  embedder: { name: "gemini", model: "gemini-embedding-001" },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  config: { retrieval: { defaultTopK: 8 } },
} as unknown as CoreDeps;

let client: Client | null = null;

async function connect(): Promise<Client> {
  const server = new McpServer({ name: "bounds-test", version: "0.0.0" });
  const caller: AuditCaller = {
    principal: { kind: "admin" },
    channel: "mcp",
  };
  registerSearchDocuments(server, deps, ADMIN_SCOPE, caller);
  registerAsk(server, deps, ADMIN_SCOPE, null, caller);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "bounds-test-client", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

afterEach(async () => {
  await client?.close();
  client = null;
  vi.clearAllMocks();
});

type JsonSchema = {
  properties?: Record<
    string,
    { maxItems?: number; items?: { format?: string } }
  >;
};

describe("MCP tool input bounds", () => {
  it("advertises the sourceIds and history bounds in the tool input schemas", async () => {
    const { tools } = await (await connect()).listTools();
    const schema = (name: string) =>
      tools.find((t) => t.name === name)?.inputSchema as JsonSchema;

    for (const name of ["search_documents", "ask"]) {
      const sourceIds = schema(name).properties?.sourceIds;
      expect(sourceIds?.maxItems, name).toBe(MAX_SOURCE_IDS);
      expect(sourceIds?.items?.format, name).toBe("uuid");
    }
    expect(schema("ask").properties?.history?.maxItems).toBe(MAX_HISTORY_TURNS);
  });

  it("rejects MAX_SOURCE_IDS + 1 ids before any search runs", async () => {
    const result = await (
      await connect()
    ).callTool({
      name: "search_documents",
      arguments: {
        query: "q",
        sourceIds: Array.from({ length: MAX_SOURCE_IDS + 1 }, () => UUID),
      },
    });
    expect(result.isError).toBe(true);
    expect(searchDocumentsMock).not.toHaveBeenCalled();
  });

  it("accepts exactly MAX_SOURCE_IDS ids", async () => {
    const result = await (
      await connect()
    ).callTool({
      name: "search_documents",
      arguments: {
        query: "q",
        sourceIds: Array.from({ length: MAX_SOURCE_IDS }, () => UUID),
      },
    });
    expect(result.isError).toBeFalsy();
    expect(searchDocumentsMock).toHaveBeenCalledTimes(1);
  });
});
