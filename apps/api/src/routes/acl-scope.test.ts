import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import {
  GroupResolutionError,
  signInternalScopeToken,
  type AuthorizationScope,
  type CallerDirectoryFacts,
  type Config,
  type GroupResolver,
} from "@rag/core";
import type { CoreDeps } from "@rag/runtime";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";

/**
 * Per-document ACL principals (D-39) as the HTTP transport resolves them:
 * bearer -> principal -> `resolveAuthorizationScope` (with the deployment's
 * group resolver) -> the scope the retriever is handed. A directory failure
 * must fail the request with 503 GROUP_RESOLUTION_FAILED before any
 * retrieval, never run with a guessed principal set.
 */

const SRC_A = "11111111-1111-1111-1111-111111111111";
const OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const GROUP = "33333333-3333-4333-8333-333333333333";
const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const SCOPED_TOKEN = "scoped-token-bbbbbbbb";
const SECRET =
  "acl-scope-test-internal-scope-secret-32bytes+xxxxxxxxxxxxxxxxxxxxx";
const GRAPH_DETAIL = "graph returned HTTP 503 from graph.microsoft.com";

const FACTS: CallerDirectoryFacts = {
  groupIds: [GROUP],
  tenantMember: true,
  tenantId: TENANT,
  resolvedAt: 0,
};

function makeDeps(groupResolver?: GroupResolver) {
  const scopes: AuthorizationScope[] = [];
  const search = vi.fn(async (_q: unknown, scope: AuthorizationScope) => {
    scopes.push(scope);
    return [];
  });
  const deps = {
    db: {} as CoreDeps["db"],
    queue: {} as CoreDeps["queue"],
    retriever: { search } as unknown as CoreDeps["retriever"],
    embedder: { name: "p", model: "m" } as CoreDeps["embedder"],
    generator: {
      answer: vi.fn(),
      answerStream: vi.fn(),
    } as unknown as CoreDeps["generator"],
    logger: pino({ level: "silent" }),
    close: async () => {},
    ...(groupResolver ? { groupResolver } : {}),
  } as CoreDeps;
  return { deps, search, scopes };
}

async function buildApp(deps: CoreDeps): Promise<FastifyInstance> {
  const app = await buildServer({
    config: {
      api: {
        tokens: [],
        principals: [{ token: SCOPED_TOKEN, allowedSourceIds: [SRC_A] }],
      },
      auth: { provider: "composite", internalScopeSecrets: [SECRET] },
      retrieval: { defaultTopK: 8 },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await app.ready();
  return app;
}

const scopeToken = () =>
  signInternalScopeToken({ sub: OID, allowedSourceIds: [SRC_A] }, SECRET);

async function post(app: FastifyInstance, url: string, credential: string) {
  return app.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${credential}` },
    payload: url === "/search" ? { query: "q" } : { question: "q" },
  });
}

describe("API per-document ACL scope", () => {
  it("hands the retriever the caller's user, group and tenant principals", async () => {
    const resolve = vi.fn(async () => FACTS);
    const { deps, scopes } = makeDeps({ resolve });
    const app = await buildApp(deps);
    try {
      const res = await post(app, "/search", await scopeToken());
      expect(res.statusCode).toBe(200);
      expect(resolve).toHaveBeenCalledWith(OID);
      expect(scopes[0]).toEqual({
        enforcedSourceIds: [SRC_A],
        aclPrincipals: [`user:${OID}`, `group:${GROUP}`, `tenant:${TENANT}`],
      });
    } finally {
      await app.close();
    }
  });

  it("a static scoped token (no subject) never reads the directory", async () => {
    const resolve = vi.fn(async () => FACTS);
    const { deps, scopes } = makeDeps({ resolve });
    const app = await buildApp(deps);
    try {
      const res = await post(app, "/search", SCOPED_TOKEN);
      expect(res.statusCode).toBe(200);
      expect(resolve).not.toHaveBeenCalled();
      expect(scopes[0]).toEqual({
        enforcedSourceIds: [SRC_A],
        aclPrincipals: [],
      });
    } finally {
      await app.close();
    }
  });

  it("without a resolver (ACL_ENFORCEMENT off) a subject gets no principals", async () => {
    const { deps, scopes } = makeDeps();
    const app = await buildApp(deps);
    try {
      expect((await post(app, "/search", await scopeToken())).statusCode).toBe(
        200,
      );
      expect(scopes[0]?.aclPrincipals).toEqual([]);
    } finally {
      await app.close();
    }
  });

  for (const url of ["/search", "/ask", "/ask/stream"]) {
    it(`API returns 503 with code GROUP_RESOLUTION_FAILED (${url})`, async () => {
      const resolve = vi.fn(async () => {
        throw new GroupResolutionError(GRAPH_DETAIL);
      });
      const { deps, search } = makeDeps({ resolve });
      const app = await buildApp(deps);
      try {
        const res = await post(app, url, await scopeToken());
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({
          error: {
            code: "GROUP_RESOLUTION_FAILED",
            message: "Service temporarily unavailable",
          },
        });
        expect(res.body).not.toContain("graph");
        expect(search).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  }

  it("resolves the directory once per request", async () => {
    const resolve = vi.fn(async () => FACTS);
    const { deps } = makeDeps({ resolve });
    const app = await buildApp(deps);
    try {
      await post(app, "/ask", await scopeToken());
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
