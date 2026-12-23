import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import type { CoreDeps } from "@rag/runtime";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";

/**
 * POST /sources/:id/permission-enforcement (D-39). Only the DB and queue are
 * faked; the real `@rag/services` decides who may toggle and what happens.
 */

const {
  getSourceMock,
  setEnforcementMock,
  createIngestionJobMock,
  enqueueSyncMock,
} = vi.hoisted(() => ({
  getSourceMock: vi.fn(),
  setEnforcementMock: vi.fn(),
  createIngestionJobMock: vi.fn(),
  enqueueSyncMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual,
    getSource: getSourceMock,
    setSourcePermissionEnforcement: setEnforcementMock,
    createIngestionJob: createIngestionJobMock,
    deleteIngestionJob: vi.fn(),
    updateIngestionJob: vi.fn(),
  };
});

vi.mock("@rag/ingestion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/ingestion")>();
  return { ...actual, enqueueSync: enqueueSyncMock };
});

const SRC = "11111111-1111-1111-1111-111111111111";
const ADMIN_TOKEN = "admin-token-aaaaaaaa";
const SCOPED_TOKEN = "scoped-token-bbbbbbbb";
const DENY_ALL_TOKEN = "deny-all-token-cccccccc";

function sourceRow(kind: string, config: Record<string, unknown> = {}) {
  return {
    id: SRC,
    kind,
    name: "Source",
    config,
    cursor: "c1",
    lastSyncedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

// By default ACL_ENFORCEMENT is on (a resolver exists); pass null for a
// deployment without one.
async function buildApp(
  groupResolver: CoreDeps["groupResolver"] | null = {
    resolve: vi.fn(),
  } as unknown as CoreDeps["groupResolver"],
): Promise<FastifyInstance> {
  const app = await buildServer({
    config: {
      api: {
        tokens: [ADMIN_TOKEN],
        principals: [
          { token: SCOPED_TOKEN, allowedSourceIds: [SRC] },
          { token: DENY_ALL_TOKEN, allowedSourceIds: [] },
        ],
      },
      auth: { provider: "static-token" },
      retrieval: { defaultTopK: 8 },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps: {
      db: {} as CoreDeps["db"],
      queue: {} as CoreDeps["queue"],
      retriever: {} as CoreDeps["retriever"],
      embedder: { name: "p", model: "m" },
      generator: null,
      logger: pino({ level: "silent" }),
      close: async () => {},
      ...(groupResolver ? { groupResolver } : {}),
    } as unknown as CoreDeps,
  });
  await app.ready();
  return app;
}

function toggle(
  app: FastifyInstance,
  token: string,
  body: unknown,
  id: string = SRC,
) {
  return app.inject({
    method: "POST",
    url: `/sources/${id}/permission-enforcement`,
    headers: { authorization: `Bearer ${token}` },
    payload: body as Record<string, unknown>,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getSourceMock.mockResolvedValue(sourceRow("sharepoint"));
  setEnforcementMock.mockResolvedValue(undefined);
  createIngestionJobMock.mockResolvedValue({ id: "ing-1" });
  enqueueSyncMock.mockResolvedValue("job-1");
});

describe("POST /sources/:id/permission-enforcement", () => {
  it.each([
    ["a source-scoped token", SCOPED_TOKEN],
    ["a deny-all token", DENY_ALL_TOKEN],
  ])("non-admin cannot toggle enforcement (403): %s", async (_n, token) => {
    const app = await buildApp();
    for (const enabled of [true, false]) {
      const res = await toggle(app, token, { enabled });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({
        error: {
          code: "FORBIDDEN",
          message:
            "changing permission enforcement requires an admin principal",
        },
      });
    }
    expect(getSourceMock).not.toHaveBeenCalled();
    expect(setEnforcementMock).not.toHaveBeenCalled();
    expect(enqueueSyncMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("an admin enabling it gets 202 with the full resync it enqueued", async () => {
    const app = await buildApp();
    const res = await toggle(app, ADMIN_TOKEN, { enabled: true });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      sourceId: SRC,
      enforcePermissions: true,
      sync: { jobId: "job-1", ingestionId: "ing-1", mode: "full" },
    });
    expect(setEnforcementMock).toHaveBeenCalledWith(
      expect.anything(),
      SRC,
      true,
    );
    expect(enqueueSyncMock.mock.calls[0]![1]).toMatchObject({ mode: "full" });
    await app.close();
  });

  // Final review #3: ACL_ENFORCEMENT off (no resolver) would hide the whole
  // source from every user without an error.
  it("enabling without a group resolver is 409 with the reason, and changes nothing", async () => {
    const app = await buildApp(null);
    const res = await toggle(app, ADMIN_TOKEN, { enabled: true });
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("ACL_ENFORCEMENT_DISABLED");
    expect(body.error.message).toMatch(/ACL_ENFORCEMENT/);
    expect(setEnforcementMock).not.toHaveBeenCalled();
    expect(enqueueSyncMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("disabling still works without a group resolver (200)", async () => {
    getSourceMock.mockResolvedValue(
      sourceRow("sharepoint", { enforcePermissions: true }),
    );
    const app = await buildApp(null);
    const res = await toggle(app, ADMIN_TOKEN, { enabled: false });
    expect(res.statusCode).toBe(200);
    expect(setEnforcementMock).toHaveBeenCalledWith(
      expect.anything(),
      SRC,
      false,
    );
    await app.close();
  });

  it("an admin disabling it gets 200 and no sync", async () => {
    getSourceMock.mockResolvedValue(
      sourceRow("sharepoint", { enforcePermissions: true }),
    );
    const app = await buildApp();
    const res = await toggle(app, ADMIN_TOKEN, { enabled: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      sourceId: SRC,
      enforcePermissions: false,
      sync: null,
    });
    expect(enqueueSyncMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses enforcePermissions on a non-SharePoint source (400)", async () => {
    getSourceMock.mockResolvedValue(sourceRow("gdrive"));
    const app = await buildApp();
    const res = await toggle(app, ADMIN_TOKEN, { enabled: true });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(setEnforcementMock).not.toHaveBeenCalled();
    await app.close();
  });

  it("an unknown source is 404", async () => {
    getSourceMock.mockResolvedValue(undefined);
    const app = await buildApp();
    const res = await toggle(app, ADMIN_TOKEN, { enabled: true });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it.each([{}, { enabled: "true" }, { enabled: 1 }, { enabled: true, x: 1 }])(
    "rejects the body %j (400) and changes nothing",
    async (body) => {
      const app = await buildApp();
      const res = await toggle(app, ADMIN_TOKEN, body);
      expect(res.statusCode).toBe(400);
      expect(setEnforcementMock).not.toHaveBeenCalled();
      await app.close();
    },
  );

  it("rejects a non-uuid id (400)", async () => {
    const app = await buildApp();
    const res = await toggle(app, ADMIN_TOKEN, { enabled: true }, "not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(getSourceMock).not.toHaveBeenCalled();
    await app.close();
  });
});
