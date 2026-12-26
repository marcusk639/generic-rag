import { beforeEach, describe, expect, it, vi } from "vitest";

// The service calls these as free functions from sibling packages, so the
// modules are mocked rather than injected (as in sources.test.ts).
const getSource = vi.fn();
const createSourceRow = vi.fn();
const setSourcePermissionEnforcement = vi.fn();
const createIngestionJob = vi.fn();
const deleteIngestionJob = vi.fn();
const updateIngestionJob = vi.fn();
const enqueueSync = vi.fn();

class SyncAlreadyRunningError extends Error {
  readonly code = "SYNC_ALREADY_RUNNING";
}

vi.mock("@rag/db", () => ({
  getSource: (...args: unknown[]) => getSource(...args),
  createSource: (...args: unknown[]) => createSourceRow(...args),
  setSourcePermissionEnforcement: (...args: unknown[]) =>
    setSourcePermissionEnforcement(...args),
  createIngestionJob: (...args: unknown[]) => createIngestionJob(...args),
  deleteIngestionJob: (...args: unknown[]) => deleteIngestionJob(...args),
  updateIngestionJob: (...args: unknown[]) => updateIngestionJob(...args),
  toPublicSource: ({ config: _config, ...rest }: Record<string, unknown>) =>
    rest,
}));

vi.mock("@rag/ingestion", () => ({
  enqueueSync: (...args: unknown[]) => enqueueSync(...args),
  SyncAlreadyRunningError,
}));

const { setPermissionEnforcement, createSource } = await import("./sources.js");
const {
  PermissionEnforcementForbiddenError,
  PermissionEnforcementUnavailableError,
} = await import("./errors.js");
import {
  ADMIN_SCOPE,
  NotFoundError,
  ValidationError,
  type AuthorizationScope,
} from "@rag/core";
import type { ServiceDeps } from "./deps.js";

const SRC = "11111111-1111-4111-8111-111111111111";
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
// ACL_ENFORCEMENT on: the runtime built a caller-group resolver.
const deps = {
  db: {},
  queue: {},
  logger,
  groupResolver: { resolve: vi.fn() },
} as unknown as ServiceDeps;
// ACL_ENFORCEMENT off (a default Azure deployment): no resolver.
const noResolverDeps = { db: {}, queue: {}, logger } as unknown as ServiceDeps;
const scoped: AuthorizationScope = {
  enforcedSourceIds: [SRC],
  aclPrincipals: [],
};

function sourceRow(
  kind: string,
  config: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id: SRC, kind, name: "s", config };
}

beforeEach(() => {
  vi.clearAllMocks();
  getSource.mockResolvedValue(sourceRow("sharepoint"));
  setSourcePermissionEnforcement.mockResolvedValue(undefined);
  createIngestionJob.mockResolvedValue({ id: "ing-1" });
  enqueueSync.mockResolvedValue("job-1");
});

describe("setPermissionEnforcement", () => {
  it.each([
    ["a source-scoped caller", scoped],
    [
      "a deny-all caller",
      { enforcedSourceIds: [], aclPrincipals: [] } as AuthorizationScope,
    ],
  ])(
    "refuses %s with FORBIDDEN before any database read",
    async (_name, scope) => {
      await expect(
        setPermissionEnforcement(deps, scope, {
          sourceId: SRC,
          enabled: true,
          actor: "x",
        }),
      ).rejects.toBeInstanceOf(PermissionEnforcementForbiddenError);
      expect(getSource).not.toHaveBeenCalled();
      expect(setSourcePermissionEnforcement).not.toHaveBeenCalled();
      expect(enqueueSync).not.toHaveBeenCalled();
    },
  );

  // Final review #3: without a resolver every scoped caller resolves to no
  // principals, so enabling would hide the whole source from everyone silently.
  it("refuses enabling with ACL_ENFORCEMENT_DISABLED when no group resolver is configured, changing nothing", async () => {
    const err = await setPermissionEnforcement(noResolverDeps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: true,
      actor: "admin",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionEnforcementUnavailableError);
    expect((err as { code: string }).code).toBe("ACL_ENFORCEMENT_DISABLED");
    expect((err as Error).message).toMatch(/ACL_ENFORCEMENT/);
    expect((err as Error).message).toMatch(/hidden/);
    expect(setSourcePermissionEnforcement).not.toHaveBeenCalled();
    expect(enqueueSync).not.toHaveBeenCalled();
  });

  it("disabling still works without a group resolver", async () => {
    getSource.mockResolvedValue(
      sourceRow("sharepoint", { enforcePermissions: true }),
    );
    const result = await setPermissionEnforcement(noResolverDeps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: false,
      actor: "admin",
    });
    expect(result).toEqual({
      sourceId: SRC,
      enforcePermissions: false,
      sync: null,
    });
    expect(setSourcePermissionEnforcement).toHaveBeenCalledWith(
      expect.anything(),
      SRC,
      false,
    );
  });

  it("throws NotFoundError for an unknown source and changes nothing", async () => {
    getSource.mockResolvedValue(undefined);
    await expect(
      setPermissionEnforcement(deps, ADMIN_SCOPE, {
        sourceId: SRC,
        enabled: true,
        actor: "admin",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(setSourcePermissionEnforcement).not.toHaveBeenCalled();
    expect(enqueueSync).not.toHaveBeenCalled();
  });

  it.each(["custom", "gdrive", "gmail", "outlook", "git-markdown"])(
    "refuses enforcePermissions on a non-SharePoint source (%s)",
    async (kind) => {
      getSource.mockResolvedValue(sourceRow(kind));
      await expect(
        setPermissionEnforcement(deps, ADMIN_SCOPE, {
          sourceId: SRC,
          enabled: true,
          actor: "admin",
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(setSourcePermissionEnforcement).not.toHaveBeenCalled();
      expect(enqueueSync).not.toHaveBeenCalled();
    },
  );

  it("enabling flips the source, then enqueues a FULL resync (not a continuation)", async () => {
    const result = await setPermissionEnforcement(deps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: true,
      actor: "admin",
    });
    expect(setSourcePermissionEnforcement).toHaveBeenCalledWith(
      deps.db,
      SRC,
      true,
    );
    expect(enqueueSync).toHaveBeenCalledOnce();
    const payload = enqueueSync.mock.calls[0]![1];
    expect(payload).toEqual({
      sourceId: SRC,
      mode: "full",
      ingestionId: "ing-1",
    });
    expect(payload).not.toHaveProperty("continuation");
    expect(result).toEqual({
      sourceId: SRC,
      enforcePermissions: true,
      sync: { jobId: "job-1", ingestionId: "ing-1", mode: "full" },
    });
  });

  it("enqueues the resync only after the toggle has committed (an in-flight sync cannot pre-empt it)", async () => {
    let commit!: () => void;
    setSourcePermissionEnforcement.mockReturnValue(
      new Promise<void>((resolve) => {
        commit = resolve;
      }),
    );
    const pending = setPermissionEnforcement(deps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: true,
      actor: "admin",
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(createIngestionJob).not.toHaveBeenCalled();
    expect(enqueueSync).not.toHaveBeenCalled();
    commit();
    await pending;
    expect(enqueueSync).toHaveBeenCalledOnce();
  });

  it("a failed toggle enqueues nothing", async () => {
    setSourcePermissionEnforcement.mockRejectedValue(new Error("db down"));
    await expect(
      setPermissionEnforcement(deps, ADMIN_SCOPE, {
        sourceId: SRC,
        enabled: true,
        actor: "admin",
      }),
    ).rejects.toThrow("db down");
    expect(createIngestionJob).not.toHaveBeenCalled();
    expect(enqueueSync).not.toHaveBeenCalled();
  });

  it("enabling an already-enforcing source does not re-hide it, but enqueues the full resync again", async () => {
    getSource.mockResolvedValue(
      sourceRow("sharepoint", { enforcePermissions: true }),
    );
    const result = await setPermissionEnforcement(deps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: true,
      actor: "admin",
    });
    expect(setSourcePermissionEnforcement).not.toHaveBeenCalled();
    expect(enqueueSync).toHaveBeenCalledOnce();
    expect(enqueueSync.mock.calls[0]![1]).toMatchObject({ mode: "full" });
    expect(result.sync).not.toBeNull();
  });

  it("an enqueue failure propagates after the toggle (documents stay hidden: fail closed)", async () => {
    enqueueSync.mockRejectedValue(new Error("pg-boss down"));
    await expect(
      setPermissionEnforcement(deps, ADMIN_SCOPE, {
        sourceId: SRC,
        enabled: true,
        actor: "admin",
      }),
    ).rejects.toThrow("pg-boss down");
    expect(setSourcePermissionEnforcement).toHaveBeenCalledWith(
      deps.db,
      SRC,
      true,
    );
    expect(updateIngestionJob).toHaveBeenCalledWith(deps.db, "ing-1", {
      status: "failed",
    });
  });

  it("disabling returns the source to source mode and enqueues nothing", async () => {
    getSource.mockResolvedValue(
      sourceRow("sharepoint", { enforcePermissions: true }),
    );
    const result = await setPermissionEnforcement(deps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: false,
      actor: "admin",
    });
    expect(setSourcePermissionEnforcement).toHaveBeenCalledWith(
      deps.db,
      SRC,
      false,
    );
    expect(enqueueSync).not.toHaveBeenCalled();
    expect(result).toEqual({
      sourceId: SRC,
      enforcePermissions: false,
      sync: null,
    });
  });

  it("disabling is allowed on any source kind (it only ever narrows nothing and widens back to source scope)", async () => {
    getSource.mockResolvedValue(sourceRow("custom"));
    await setPermissionEnforcement(deps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: false,
      actor: "admin",
    });
    expect(setSourcePermissionEnforcement).toHaveBeenCalledWith(
      deps.db,
      SRC,
      false,
    );
  });

  it("logs ids, the flag and the actor only", async () => {
    await setPermissionEnforcement(deps, ADMIN_SCOPE, {
      sourceId: SRC,
      enabled: true,
      actor: "admin",
    });
    expect(logger.info).toHaveBeenCalledWith(
      {
        sourceId: SRC,
        enforcePermissions: true,
        actor: "admin",
        ingestionId: "ing-1",
        marker: "source.permission_enforcement_set",
      },
      "source permission enforcement set",
    );
  });
});

describe("createSource and enforcePermissions", () => {
  it.each(["sharepoint", "custom"])(
    "refuses an enforcePermissions key in a new %s source's config (it has one writer)",
    async (kind) => {
      await expect(
        createSource(deps, ADMIN_SCOPE, {
          kind: kind as "sharepoint",
          name: "s",
          config: { siteId: "x", enforcePermissions: false },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(createSourceRow).not.toHaveBeenCalled();
    },
  );
});
