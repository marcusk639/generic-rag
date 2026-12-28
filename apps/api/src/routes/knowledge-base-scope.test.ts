import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { AuthorizationScope, Config } from "@rag/core";
import type { CoreDeps } from "@rag/runtime";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";

/**
 * Two agents on one deployment, each bound to its own knowledge base
 * (CONSUMER_KNOWLEDGE_BASES): a request is narrowed to its consumer's sources
 * before retrieval, whatever else the credential could read.
 */

const SHAREPOINT = "11111111-1111-1111-1111-111111111111";
const DRIVE = "22222222-2222-2222-2222-222222222222";
const PAYROLL = "33333333-3333-3333-3333-333333333333";
const HR_TOKEN = "hr-agent-token-aaaaaaaa";
const PAYROLL_TOKEN = "payroll-agent-token-bbbbbbbb";

function makeDeps() {
  const scopes: AuthorizationScope[] = [];
  const search = vi.fn(async (_q: unknown, scope: AuthorizationScope) => {
    scopes.push(scope);
    return [];
  });
  const accessGrants = vi.fn(async () => [PAYROLL]);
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
    scopeResolver: {
      accessGrants,
      knowledgeBases: new Map([
        ["hr-agent", [SHAREPOINT, DRIVE]],
        ["payroll-agent", [PAYROLL]],
      ]),
    },
  } as CoreDeps;
  return { deps, scopes, accessGrants };
}

async function buildApp(deps: CoreDeps): Promise<FastifyInstance> {
  const all = [SHAREPOINT, DRIVE, PAYROLL];
  const app = await buildServer({
    config: {
      api: {
        tokens: [],
        principals: [
          { token: HR_TOKEN, allowedSourceIds: all, consumerId: "hr-agent" },
          {
            token: PAYROLL_TOKEN,
            allowedSourceIds: all,
            consumerId: "payroll-agent",
          },
        ],
      },
      auth: { provider: "composite", internalScopeSecrets: [] },
      retrieval: { defaultTopK: 8 },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await app.ready();
  return app;
}

const search = (app: FastifyInstance, token: string) =>
  app.inject({
    method: "POST",
    url: "/search",
    headers: { authorization: `Bearer ${token}` },
    payload: { query: "q" },
  });

describe("API knowledge-base scope", () => {
  it("narrows each agent to its own knowledge base", async () => {
    const { deps, scopes, accessGrants } = makeDeps();
    const app = await buildApp(deps);
    try {
      expect((await search(app, HR_TOKEN)).statusCode).toBe(200);
      expect((await search(app, PAYROLL_TOKEN)).statusCode).toBe(200);
      expect(scopes.map((s) => s.enforcedSourceIds)).toEqual([
        [SHAREPOINT, DRIVE],
        [PAYROLL],
      ]);
      // A static token is not a directory user: no grant lookup.
      expect(accessGrants).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
