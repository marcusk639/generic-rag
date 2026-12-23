import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationScope } from "@rag/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CoreDeps } from "@rag/runtime";

// Only the DB and queue are faked: the REAL `@rag/services` runs underneath,
// so the scope decision exercised here is the one production makes.
const { getSourceMock, createIngestionJobMock, enqueueSyncMock } = vi.hoisted(
  () => ({
    getSourceMock: vi.fn(),
    createIngestionJobMock: vi.fn(),
    enqueueSyncMock: vi.fn(),
  }),
);

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual,
    getSource: getSourceMock,
    createIngestionJob: createIngestionJobMock,
    deleteIngestionJob: vi.fn(),
    updateIngestionJob: vi.fn(),
  };
});

vi.mock("@rag/ingestion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/ingestion")>();
  return { ...actual, enqueueSync: enqueueSyncMock };
});

import { registerTriggerSync } from "./trigger-sync.js";

/** Captures the handler passed to `registerTool` so it can be invoked directly. */
function fakeServer() {
  const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
  const server = {
    registerTool: (
      name: string,
      _config: unknown,
      handler: (args: unknown) => Promise<unknown>,
    ) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  return { server, handlers };
}

const SRC_A = "11111111-1111-1111-1111-111111111111";
const SRC_B = "22222222-2222-2222-2222-222222222222";

const SCOPED_A: AuthorizationScope = {
  enforcedSourceIds: [SRC_A],
  aclPrincipals: [],
};
const ADMIN_SCOPE: AuthorizationScope = {
  enforcedSourceIds: null,
  aclPrincipals: null,
};
const DENY_ALL: AuthorizationScope = {
  enforcedSourceIds: [],
  aclPrincipals: [],
};

type ToolResult = {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent?: Record<string, unknown>;
};

function makeDeps(): CoreDeps {
  return {
    db: {} as CoreDeps["db"],
    queue: {} as CoreDeps["queue"],
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  } as unknown as CoreDeps;
}

async function run(scope: AuthorizationScope, args: object) {
  const { server, handlers } = fakeServer();
  registerTriggerSync(server, makeDeps(), scope);
  return (await handlers.get("trigger_sync")!(args)) as ToolResult;
}

beforeEach(() => {
  vi.resetAllMocks();
  getSourceMock.mockImplementation(async (_db: unknown, id: string) => ({
    id,
    kind: "sharepoint",
    name: id === SRC_A ? "Source A" : "Source B",
    config: {},
  }));
  createIngestionJobMock.mockResolvedValue({ id: "ing-1" });
  enqueueSyncMock.mockResolvedValue("job-1");
});

describe("trigger_sync tool — scope enforcement", () => {
  it.each([
    ["a scoped session outside its allow-list", SCOPED_A, SRC_B],
    ["a deny-all session", DENY_ALL, SRC_A],
  ])(
    "refuses %s with the plain not-found text, touching nothing",
    async (_l, scope, sourceId) => {
      const result = await run(scope, { sourceId, mode: "incremental" });

      expect(result).toEqual({
        content: [{ type: "text", text: `Source ${sourceId} not found.` }],
        isError: true,
      });
      expect(getSourceMock).not.toHaveBeenCalled();
      expect(createIngestionJobMock).not.toHaveBeenCalled();
      expect(enqueueSyncMock).not.toHaveBeenCalled();
    },
  );

  it("answers an existing out-of-scope source exactly like a missing one", async () => {
    const forbidden = await run(SCOPED_A, { sourceId: SRC_B });
    getSourceMock.mockResolvedValue(undefined);
    const missing = await run(ADMIN_SCOPE, { sourceId: SRC_B });
    expect(missing.isError).toBe(true);
    expect(forbidden).toEqual(missing);
  });

  it("allows a scoped session to sync a source WITHIN its allow-list", async () => {
    const result = await run(SCOPED_A, { sourceId: SRC_A });

    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('"Source A"');
    expect(result.structuredContent).toEqual({
      jobId: "job-1",
      ingestionId: "ing-1",
      sourceId: SRC_A,
      mode: "incremental",
    });
  });

  it("allows an admin session to sync ANY source", async () => {
    const result = await run(ADMIN_SCOPE, { sourceId: SRC_B, mode: "full" });

    expect(result.isError).toBeUndefined();
    expect(enqueueSyncMock).toHaveBeenCalledWith(expect.anything(), {
      sourceId: SRC_B,
      mode: "full",
      ingestionId: "ing-1",
    });
  });
});
