import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import { signInternalScopeToken } from "@rag/core";
import type { FastifyInstance } from "fastify";
import type { CoreDeps } from "@rag/runtime";

const db = vi.hoisted(() => ({
  listAccessGroups: vi.fn(),
  createAccessGroup: vi.fn(),
  getAccessGroup: vi.fn(),
  listGroupMembers: vi.fn(),
  grantGroupMembership: vi.fn(),
  revokeGroupMembership: vi.fn(),
  listGroupSources: vi.fn(),
  grantGroupSource: vi.fn(),
  revokeGroupSource: vi.fn(),
  getSource: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  ...db,
}));

const { buildServer } = await import("../server.js");

const ADMIN = "admin-token-aaaaaaaaaaaa";
const PLAIN_ADMIN = "plain-admin-token-bbbbbbbb";
const SCOPED = "scoped-token-cccccccccccc";
const SCOPE_SECRET = "e".repeat(64);
const BASE = "/admin/access-groups";
const SOURCE = "11111111-1111-4111-8111-111111111111";

const config = {
  api: {
    tokens: [PLAIN_ADMIN],
    principals: [
      { token: ADMIN, allowedSourceIds: [], isAdmin: true, label: "ops" },
      { token: SCOPED, allowedSourceIds: [SOURCE], label: "scoped" },
    ],
  },
  auth: {
    provider: "composite",
    internalScopeSecrets: [{ consumerId: "web", secret: SCOPE_SECRET }],
  },
  retrieval: { defaultTopK: 4 },
  sensitivePatternSets: ["us-identifiers"],
  neverAllowLabels: [],
} as unknown as Config;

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
const GROUP = {
  id: "g1",
  name: "Finance",
  description: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  createdBy: "ops",
};

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  db.getAccessGroup.mockResolvedValue(GROUP);
  db.getSource.mockResolvedValue({ id: SOURCE });
});

const ROUTES = [
  { method: "GET", url: BASE },
  { method: "POST", url: BASE, payload: { bogus: 1 } },
  { method: "GET", url: `${BASE}/g1` },
  { method: "GET", url: `${BASE}/g1/members` },
  { method: "POST", url: `${BASE}/g1/members`, payload: {} },
  { method: "DELETE", url: `${BASE}/g1/members/u1` },
  { method: "GET", url: `${BASE}/g1/sources` },
  { method: "POST", url: `${BASE}/g1/sources`, payload: { sourceId: "x" } },
  { method: "DELETE", url: `${BASE}/g1/sources/not-a-uuid` },
] as const;

describe("access-group routes: authorization", () => {
  it("refuses a scoped API principal on every route, before validation", async () => {
    const a = await app();
    for (const route of ROUTES) {
      const res = await a.inject({ ...route, headers: auth(SCOPED) });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
    }
    for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
  });

  it("refuses a web BFF scope token on every route", async () => {
    const a = await app();
    const token = await signInternalScopeToken(
      { sub: "oid-1", allowedSourceIds: [SOURCE] },
      SCOPE_SECRET,
    );
    for (const route of ROUTES) {
      const res = await a.inject({ ...route, headers: auth(token) });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
    }
    for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
  });

  it("refuses an unauthenticated call", async () => {
    const a = await app();
    const res = await a.inject({ method: "GET", url: BASE });
    expect(res.statusCode).toBe(401);
  });
});

describe("access-group routes: admin", () => {
  it("validates input for an admin (400)", async () => {
    const a = await app();
    for (const route of ROUTES.filter((r) => r.method !== "GET")) {
      if (route.url.endsWith("/members/u1")) continue; // a valid path
      const res = await a.inject({ ...route, headers: auth(ADMIN) });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(400);
    }
  });

  it("creates a group (201) attributed to the principal's label, 409 on a taken name", async () => {
    const a = await app();
    db.createAccessGroup.mockResolvedValueOnce({ status: "ok", group: GROUP });
    const res = await a.inject({
      method: "POST",
      url: BASE,
      headers: auth(ADMIN),
      payload: { name: "  Finance  " },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: "g1", name: "Finance" });
    expect(db.createAccessGroup).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "Finance", createdBy: "ops" }),
    );

    db.createAccessGroup.mockResolvedValueOnce({ status: "name_taken" });
    const dup = await a.inject({
      method: "POST",
      url: BASE,
      headers: auth(ADMIN),
      payload: { name: "Finance" },
    });
    expect(dup.statusCode).toBe(409);
  });

  it("a plain static admin token (no label) is attributed by its fingerprint", async () => {
    const a = await app();
    db.grantGroupMembership.mockResolvedValue({ groupId: "g1", userId: "u1" });
    const res = await a.inject({
      method: "POST",
      url: `${BASE}/g1/members`,
      headers: auth(PLAIN_ADMIN),
      payload: { userId: "u1" },
    });
    expect(res.statusCode).toBe(200);
    const grantedBy = db.grantGroupMembership.mock.calls[0]![1].grantedBy;
    expect(grantedBy).toMatch(/^token:[0-9a-f]{12}$/);
  });

  it("maps not_found to 404 and a soft revoke to 204", async () => {
    const a = await app();
    db.getAccessGroup.mockResolvedValueOnce(null);
    const missing = await a.inject({
      method: "GET",
      url: `${BASE}/nope`,
      headers: auth(ADMIN),
    });
    expect(missing.statusCode).toBe(404);

    db.revokeGroupMembership.mockResolvedValueOnce(true);
    const removed = await a.inject({
      method: "DELETE",
      url: `${BASE}/g1/members/u1`,
      headers: auth(ADMIN),
    });
    expect(removed.statusCode).toBe(204);
    expect(db.revokeGroupMembership).toHaveBeenCalledWith(expect.anything(), {
      groupId: "g1",
      userId: "u1",
      revokedBy: "ops",
    });

    db.revokeGroupSource.mockResolvedValueOnce(false);
    const noGrant = await a.inject({
      method: "DELETE",
      url: `${BASE}/g1/sources/${SOURCE}`,
      headers: auth(ADMIN),
    });
    expect(noGrant.statusCode).toBe(404);
  });

  it("grants a source: 201 when new, 200 when already active", async () => {
    const a = await app();
    const grant = { groupId: "g1", sourceId: SOURCE };
    db.grantGroupSource
      .mockResolvedValueOnce({ grant, created: true })
      .mockResolvedValueOnce({ grant, created: false });
    for (const expected of [201, 200]) {
      const res = await a.inject({
        method: "POST",
        url: `${BASE}/g1/sources`,
        headers: auth(ADMIN),
        payload: { sourceId: SOURCE },
      });
      expect(res.statusCode).toBe(expected);
      expect(res.json()).toMatchObject(grant);
    }
  });

  it("passes includeRevoked through to the listings", async () => {
    const a = await app();
    db.listGroupMembers.mockResolvedValue([]);
    db.listGroupSources.mockResolvedValue([]);
    await a.inject({
      method: "GET",
      url: `${BASE}/g1/members?includeRevoked=true`,
      headers: auth(ADMIN),
    });
    await a.inject({
      method: "GET",
      url: `${BASE}/g1/sources`,
      headers: auth(ADMIN),
    });
    expect(db.listGroupMembers).toHaveBeenCalledWith(expect.anything(), "g1", {
      includeRevoked: true,
    });
    expect(db.listGroupSources).toHaveBeenCalledWith(expect.anything(), "g1", {
      includeRevoked: false,
    });
  });
});
