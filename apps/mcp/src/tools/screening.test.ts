import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AuditCaller } from "@rag/services";
import type { CoreDeps } from "@rag/runtime";
import { registerAsk } from "./ask.js";
import { registerSearchDocuments } from "./search-documents.js";
import {
  ANSWER,
  CLIENT_NAME,
  CLIENT_QUERY,
  chunkIds,
  MIXED_CORPUS,
  P_CLEAN,
  P_CLIENT,
  P_SSN,
  P_US_TAX,
  questionRefusal,
  refusedRow,
  screeningDeps,
  searchQueryRefusal,
  SSN,
  SSN_QUERY,
  US_TAX_SETS,
  US_TAX_TEXT,
  type ScreeningSpec,
} from "./screening.test-harness.js";

/**
 * Screening on the MCP `search_documents` and `ask` tools, through the real
 * tool handlers, real `@rag/services`, the real content screen and the real
 * `OpenAIGenerator` (SDK stubbed).
 */

type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;

function tools(spec: ScreeningSpec) {
  const fixture = screeningDeps(spec);
  const deps = fixture.deps as unknown as CoreDeps;
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: Handler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const caller: AuditCaller = { principal: { kind: "admin" }, channel: "mcp" };
  const scope = { enforcedSourceIds: null, aclPrincipals: null };
  registerSearchDocuments(server, deps, scope, caller);
  registerAsk(server, deps, scope, null, caller);
  return {
    ...fixture,
    search: (query: string) => handlers.get("search_documents")!({ query }),
    ask: (question: string) => handlers.get("ask")!({ question }),
  };
}

const refused = (message: string) => ({
  content: [{ type: "text", text: message }],
  structuredContent: { error: { code: "COMPLIANCE_VIOLATION", message } },
  isError: true,
});

const resultIds = (r: CallToolResult) =>
  chunkIds(
    (r.structuredContent as { results: Array<{ chunk: { id: string } }> })
      .results,
  );

describe("search_documents tool — query screening", () => {
  it.each([
    ["an SSN", SSN_QUERY, "ssn"],
    ["a protected name", CLIENT_QUERY, "protected-term"],
  ])(
    "refuses a query carrying %s before retrieval",
    async (_label, query, category) => {
      const t = tools({ corpus: [P_CLEAN], generator: false });
      expect(await t.search(query)).toEqual(
        refused(searchQueryRefusal(category)),
      );
      expect(t.queries).toEqual([]);
      expect(t.rows).toEqual([
        expect.objectContaining(refusedRow("search", "mcp")),
      ]);
    },
  );

  it("refuses a us-tax query under block on a search-only deployment", async () => {
    const t = tools({
      corpus: [P_CLEAN],
      generator: false,
      sensitivePolicy: "block",
      sensitivePatternSets: US_TAX_SETS,
    });
    expect((await t.search(US_TAX_TEXT)).isError).toBe(true);
  });
});

describe("search_documents tool — result screening", () => {
  it("drops a passage carrying an SSN and one naming a client", async () => {
    const t = tools({ corpus: MIXED_CORPUS, generator: false });
    const out = await t.search("open a client record");
    expect(resultIds(out)).toEqual(["chunk-clean"]);
    expect(JSON.stringify(out)).not.toContain(SSN);
    expect(JSON.stringify(out)).not.toContain(CLIENT_NAME);
    expect(t.rows).toEqual([
      expect.objectContaining({
        endpoint: "search",
        outcome: "ok",
        chunkIds: ["chunk-clean"],
        screenedOutCount: 2,
      }),
    ]);
  });

  it("drops a us-tax passage under block with the us-tax pattern set", async () => {
    const t = tools({
      corpus: [P_US_TAX, P_CLEAN],
      generator: false,
      sensitivePolicy: "block",
      sensitivePatternSets: US_TAX_SETS,
    });
    expect(resultIds(await t.search("penalty letters"))).toEqual([
      "chunk-clean",
    ]);
  });
});

describe("ask tool — screening", () => {
  it.each([
    ["an SSN", SSN_QUERY, "ssn"],
    ["a protected name", CLIENT_QUERY, "protected-term"],
  ])(
    "refuses a question carrying %s before retrieval",
    async (_label, question, category) => {
      const t = tools({ corpus: [P_CLEAN], generator: true });
      expect(await t.ask(question)).toEqual(refused(questionRefusal(category)));
      expect(t.queries).toEqual([]);
      expect(t.sdkCalls).toEqual([]);
      expect(t.rows).toEqual([
        expect.objectContaining(refusedRow("ask", "mcp")),
      ]);
    },
  );

  it("drops an SSN passage and a protected-term passage before the model call", async () => {
    const t = tools({ corpus: MIXED_CORPUS, generator: true });
    const out = await t.ask("how do I open a client record");
    expect(t.sdkCalls).toHaveLength(1);
    expect(t.sdkCalls[0]!.prompt).toContain(P_CLEAN.text);
    expect(t.sdkCalls[0]!.prompt).not.toContain(SSN);
    expect(t.sdkCalls[0]!.prompt).not.toContain(CLIENT_NAME);
    expect(out.structuredContent).toMatchObject({
      answer: ANSWER,
      citations: [
        { index: 1, documentId: "doc-clean", chunkId: "chunk-clean" },
      ],
      retrievedCount: 1,
    });
    expect(t.rows).toEqual([
      expect.objectContaining({
        endpoint: "ask",
        outcome: "ok",
        chunkIds: ["chunk-clean"],
        screenedOutCount: 2,
      }),
    ]);
  });

  it("records the full context length when every passage was dropped", async () => {
    const t = tools({ corpus: [P_SSN, P_CLIENT], generator: true });
    const out = await t.ask("how do I open a client record");
    expect(out.isError).toBe(true);
    expect(t.sdkCalls).toEqual([]);
    expect(t.rows).toEqual([
      expect.objectContaining({
        outcome: "error",
        errorCode: "COMPLIANCE_VIOLATION",
        retrievedCount: 0,
        screenedOutCount: 2,
      }),
    ]);
  });
});
