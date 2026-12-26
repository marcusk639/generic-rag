import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationScope } from "@rag/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CoreDeps } from "@rag/runtime";

// Only the DB is faked: the REAL `@rag/services` runs underneath, so the scope
// decision exercised here — for the most destructive operation in the system —
// is the one production makes.
const { getSourceMock, purgeSourceQueryMock } = vi.hoisted(() => ({
  getSourceMock: vi.fn(),
  purgeSourceQueryMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual,
    getSource: getSourceMock,
    purgeSource: purgeSourceQueryMock,
  };
});

import { registerPurgeSource } from "./purge-source.js";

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
    objectStore: null,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  } as unknown as CoreDeps;
}

async function run(scope: AuthorizationScope, sourceId: string) {
  const { server, handlers } = fakeServer();
  registerPurgeSource(server, makeDeps(), scope);
  return (await handlers.get("purge_source")!({ sourceId })) as ToolResult;
}

beforeEach(() => {
  vi.resetAllMocks();
  getSourceMock.mockImplementation(async (_db: unknown, id: string) => ({
    id,
    kind: "sharepoint",
    name: id === SRC_A ? "Source A" : "Source B",
    config: {},
  }));
  purgeSourceQueryMock.mockResolvedValue({ deleted: true, storageKeys: [] });
});

describe("purge_source tool — scope enforcement", () => {
  it("allows an admin-scoped (enforcedSourceIds: null) session to purge any source", async () => {
    const result = await run(ADMIN_SCOPE, SRC_B);

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      sourceId: SRC_B,
      name: "Source B",
      purged: true,
    });
    expect(purgeSourceQueryMock).toHaveBeenCalledWith(expect.anything(), SRC_B);
  });

  it("allows a scoped session to purge a source within its enforcedSourceIds", async () => {
    const result = await run(SCOPED_A, SRC_A);

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.purged).toBe(true);
    expect(purgeSourceQueryMock).toHaveBeenCalledWith(expect.anything(), SRC_A);
  });

  it.each([
    ["a scoped session outside its enforcedSourceIds", SCOPED_A, SRC_B],
    ["a deny-all session", DENY_ALL, SRC_A],
  ])(
    "refuses %s with the plain not-found text, never purging",
    async (_l, scope, sourceId) => {
      const result = await run(scope, sourceId);

      expect(result).toEqual({
        content: [{ type: "text", text: `Source ${sourceId} not found.` }],
        isError: true,
      });
      expect(getSourceMock).not.toHaveBeenCalled();
      expect(purgeSourceQueryMock).not.toHaveBeenCalled();
    },
  );

  it("answers an existing out-of-scope source exactly like a missing one", async () => {
    const forbidden = await run(SCOPED_A, SRC_B);
    getSourceMock.mockResolvedValue(undefined);
    const missing = await run(ADMIN_SCOPE, SRC_B);
    expect(missing.isError).toBe(true);
    expect(forbidden).toEqual(missing);
  });

  it("gives the plain not-found text when the source vanishes before the purge", async () => {
    purgeSourceQueryMock.mockResolvedValue({ deleted: false, storageKeys: [] });
    const result = await run(ADMIN_SCOPE, SRC_B);
    expect(result).toEqual({
      content: [{ type: "text", text: `Source ${SRC_B} not found.` }],
      isError: true,
    });
  });
});
