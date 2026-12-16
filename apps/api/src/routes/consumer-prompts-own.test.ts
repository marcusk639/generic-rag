import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import type { FastifyInstance } from "fastify";
import type { CoreDeps } from "@rag/runtime";

/**
 * Client admins (`canManageOwnPrompt`) manage the prompt of their OWN
 * consumer through the same admin routes, and nothing else. The global
 * prompt-admin path is covered in `consumer-prompts.test.ts`.
 */

const db = vi.hoisted(() => ({
  getActiveConsumerPrompt: vi.fn(),
  putConsumerPrompt: vi.fn(),
  revokeConsumerPrompt: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  ...db,
}));

const { buildServer } = await import("../server.js");

const ACME_ADMIN = "acme-client-admin-aaaaaaaa";
const ACME_STAFF = "acme-staff-bbbbbbbb";
const LNG_ADMIN = "lng-client-admin-cccccccc";
const GLOBAL_ADMIN = "global-prompt-admin-dddddddd";

const path = (consumerId: string) =>
  `/admin/consumers/${consumerId}/prompts/generation-system`;

const config = {
  api: {
    tokens: [],
    principals: [
      {
        token: ACME_ADMIN,
        allowedSourceIds: ["s-acme"],
        consumerId: "acme",
        canManageOwnPrompt: true,
        label: "acme admin",
      },
      { token: ACME_STAFF, allowedSourceIds: ["s-acme"], consumerId: "acme" },
      {
        token: LNG_ADMIN,
        allowedSourceIds: ["s-lng"],
        consumerId: "lng",
        canManageOwnPrompt: true,
        label: "lng admin",
      },
      {
        token: GLOBAL_ADMIN,
        allowedSourceIds: [],
        isAdmin: true,
        canManagePrompts: true,
        label: "ops admin",
      },
    ],
  },
  auth: { provider: "composite" },
  retrieval: { defaultTopK: 4 },
  sensitivePatternSets: ["us-identifiers"],
  neverAllowLabels: [],
} as unknown as Config;

function record(over: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    consumerId: "acme",
    promptName: "generation-system",
    mode: "combine",
    content: "Answer as the organisation's procedures assistant.",
    contentSha256: "x",
    screening: {
      ok: true,
      screenerVersion: "1",
      findings: [],
      truncated: false,
    },
    screeningVersion: "1",
    createdBy: "acme admin",
    createdAt: new Date("2026-10-27T00:00:00Z"),
    ...over,
  };
}

async function app(): Promise<FastifyInstance> {
  const logger = pino({ level: "silent" });
  const deps = {
    db: {} as CoreDeps["db"],
    queue: {} as CoreDeps["queue"],
    retriever: {} as CoreDeps["retriever"],
    embedder: { name: "e", model: "m" } as CoreDeps["embedder"],
    generator: null,
    objectStore: null,
    logger,
    close: async () => {},
  } as CoreDeps;
  const a = await buildServer({ config, logger, deps });
  await a.ready();
  return a;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

const METHODS = [
  ["GET", ""],
  ["PUT", ""],
  ["POST", "/preview"],
  ["DELETE", ""],
] as const;

function inject(
  a: FastifyInstance,
  method: (typeof METHODS)[number][0],
  url: string,
  token: string,
) {
  return a.inject({
    method,
    url,
    headers: auth(token),
    ...(method === "PUT" || method === "POST"
      ? { payload: { mode: "combine", content: "Be brief." } }
      : {}),
  });
}

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  db.getActiveConsumerPrompt.mockResolvedValue(record());
  db.putConsumerPrompt.mockImplementation(async (_db, input) => ({
    status: "ok",
    record: record({ id: "new-id", content: input.content }),
    replacedId: "row-1",
  }));
  db.revokeConsumerPrompt.mockResolvedValue({ status: "ok", id: "row-1" });
});

describe("client admin on its own consumer", () => {
  it("is allowed on every method", async () => {
    const a = await app();
    try {
      for (const [method, suffix] of METHODS) {
        const res = await inject(
          a,
          method,
          `${path("acme")}${suffix}`,
          ACME_ADMIN,
        );
        expect(res.statusCode, `${method} ${suffix}`).toBe(
          method === "DELETE" ? 204 : 200,
        );
      }
    } finally {
      await a.close();
    }
  });

  it("records the client admin as the actor and writes only its consumer", async () => {
    const a = await app();
    try {
      const res = await inject(a, "PUT", path("acme"), ACME_ADMIN);
      expect(res.statusCode).toBe(200);
      expect(db.putConsumerPrompt.mock.calls[0]![1]).toMatchObject({
        consumerId: "acme",
        actor: "acme admin",
      });
      await inject(a, "DELETE", path("acme"), ACME_ADMIN);
      expect(db.revokeConsumerPrompt.mock.calls[0]![1]).toMatchObject({
        consumerId: "acme",
        actor: "acme admin",
      });
    } finally {
      await a.close();
    }
  });

  it("may use replace mode (the safety floor is still kept)", async () => {
    const a = await app();
    try {
      const res = await a.inject({
        method: "POST",
        url: `${path("acme")}/preview`,
        headers: auth(ACME_ADMIN),
        payload: { mode: "replace", content: "You are the Acme assistant." },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().composedSystemPrompt).toContain("## Untrusted content");
    } finally {
      await a.close();
    }
  });
});

describe("client admin on another consumer", () => {
  it.each([
    ["acme admin → lng", ACME_ADMIN, "lng"],
    ["lng admin → acme", LNG_ADMIN, "acme"],
    ["acme admin → case variant", ACME_ADMIN, "ACME"],
    ["acme admin → prefix variant", ACME_ADMIN, "acme2"],
  ])("%s is 403 on every method and touches nothing", async (_n, token, id) => {
    const a = await app();
    try {
      for (const [method, suffix] of METHODS) {
        const res = await inject(a, method, `${path(id)}${suffix}`, token);
        expect(res.statusCode, `${method} ${suffix}`).toBe(403);
        expect(res.json().error.code).toBe("FORBIDDEN");
      }
      expect(db.getActiveConsumerPrompt).not.toHaveBeenCalled();
      expect(db.putConsumerPrompt).not.toHaveBeenCalled();
      expect(db.revokeConsumerPrompt).not.toHaveBeenCalled();
    } finally {
      await a.close();
    }
  });

  it("403 does not reveal whether the other consumer has a prompt", async () => {
    const a = await app();
    try {
      db.getActiveConsumerPrompt.mockResolvedValue(null);
      const none = await inject(a, "GET", path("lng"), ACME_ADMIN);
      db.getActiveConsumerPrompt.mockResolvedValue(
        record({ consumerId: "lng" }),
      );
      const some = await inject(a, "GET", path("lng"), ACME_ADMIN);
      expect(none.statusCode).toBe(403);
      expect(some.statusCode).toBe(403);
      expect(none.body).toBe(some.body);
    } finally {
      await a.close();
    }
  });
});

describe("unchanged paths", () => {
  it("staff of the same consumer without the grant are 403", async () => {
    const a = await app();
    try {
      for (const [method, suffix] of METHODS) {
        const res = await inject(
          a,
          method,
          `${path("acme")}${suffix}`,
          ACME_STAFF,
        );
        expect(res.statusCode, `${method} ${suffix}`).toBe(403);
      }
    } finally {
      await a.close();
    }
  });

  it("a global prompt admin still manages any consumer", async () => {
    const a = await app();
    try {
      for (const id of ["acme", "lng"]) {
        expect(
          (await inject(a, "PUT", path(id), GLOBAL_ADMIN)).statusCode,
        ).toBe(200);
      }
    } finally {
      await a.close();
    }
  });
});
