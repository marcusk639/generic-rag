import { describe, expect, it, vi } from "vitest";
import type { Config, GroupResolver } from "@rag/core";

const resolveSourceIdsForUser = vi.fn(async () => ["src-a"]);
vi.mock("@rag/db", () => ({ resolveSourceIdsForUser }));

const { buildScopeResolverDeps } = await import("./scope-resolver.js");

const db = {} as never;
const auth = (over: Partial<Config["auth"]> = {}) =>
  ({
    auth: { knowledgeBases: {}, userGrants: false, ...over },
  }) as unknown as Config;

describe("buildScopeResolverDeps", () => {
  it("passes the group resolver through and adds nothing by default", () => {
    const groupResolver = { resolve: vi.fn() } as unknown as GroupResolver;
    expect(buildScopeResolverDeps(auth(), db, groupResolver)).toEqual({
      groupResolver,
    });
  });

  it("builds the knowledge-base map from config", () => {
    const deps = buildScopeResolverDeps(
      auth({ knowledgeBases: { "hr-agent": ["a", "b"] } }),
      db,
      undefined,
    );
    expect(deps.knowledgeBases?.get("hr-agent")).toEqual(["a", "b"]);
    expect(deps.knowledgeBases?.get("other")).toBeUndefined();
  });

  it("reads a user's grants with the same query the web app uses", async () => {
    const deps = buildScopeResolverDeps(
      auth({ userGrants: true }),
      db,
      undefined,
    );
    await expect(deps.accessGrants?.("oid-1")).resolves.toEqual(["src-a"]);
    expect(resolveSourceIdsForUser).toHaveBeenCalledWith(db, "oid-1");
  });
});
