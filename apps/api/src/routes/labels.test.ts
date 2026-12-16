import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import { signInternalScopeToken } from "@rag/core";
import type { FastifyInstance } from "fastify";
import type { CoreDeps } from "@rag/runtime";

const db = vi.hoisted(() => ({
  listLabels: vi.fn(),
  getLabel: vi.fn(),
  createLabel: vi.fn(),
  updateLabel: vi.fn(),
  retireLabel: vi.fn(),
  getCurrentPolicy: vi.fn(),
  listPolicyVersions: vi.fn(),
  appendPolicyVersion: vi.fn(),
  setSourceLabel: vi.fn(),
  getSource: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  ...db,
}));

const { buildServer } = await import("../server.js");

const LABEL_ADMIN = "label-admin-token-aaaaaaaa";
const ADMIN = "admin-token-bbbbbbbbbbbbbbbb";
const PLAIN_ADMIN = "plain-admin-token-cccccccc";
const SCOPED = "scoped-token-dddddddddddddd";
const SCOPE_SECRET = "e".repeat(64);
const LABEL = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";

const config = {
  api: {
    tokens: [PLAIN_ADMIN],
    principals: [
      {
        token: LABEL_ADMIN,
        allowedSourceIds: [],
        isAdmin: true,
        canManageLabels: true,
        label: "labels-ops",
      },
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
} as unknown as Config;

const send = vi.fn();

async function app(neverAllow: string[] = []): Promise<FastifyInstance> {
  const logger = pino({ level: "silent" });
  const deps = {
    db: {} as CoreDeps["db"],
    queue: { send } as unknown as CoreDeps["queue"],
    retriever: {} as CoreDeps["retriever"],
    embedder: { name: "e", model: "m" } as CoreDeps["embedder"],
    generator: null,
    objectStore: null,
    neverAllowLabels: neverAllow,
    logger,
    close: async () => {},
  } as unknown as CoreDeps;
  const a = await buildServer({ config, logger, deps });
  await a.ready();
  return a;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const ROW = {
  id: LABEL,
  name: "Open",
  rank: 0,
  externalId: null,
  exposeSourceUrl: false,
  description: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  createdBy: "labels-ops",
  updatedAt: null,
  updatedBy: null,
  retiredAt: null,
  retiredBy: null,
};

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  send.mockReset().mockResolvedValue("job-1");
  db.listLabels.mockResolvedValue([ROW]);
  db.getLabel.mockResolvedValue(ROW);
  db.getCurrentPolicy.mockResolvedValue(null);
  db.getSource.mockResolvedValue({ id: SOURCE });
});

const READS = [
  { method: "GET", url: "/admin/labels" },
  { method: "GET", url: "/admin/label-policy" },
  { method: "GET", url: "/admin/label-policy/versions" },
] as const;
const WRITES = [
  { method: "POST", url: "/admin/labels", payload: { bogus: 1 } },
  { method: "PATCH", url: `/admin/labels/${LABEL}`, payload: {} },
  { method: "DELETE", url: "/admin/labels/not-a-uuid" },
  { method: "POST", url: "/admin/label-policy", payload: {} },
  { method: "PUT", url: `/admin/sources/${SOURCE}/label`, payload: {} },
] as const;

describe("label routes: authorization", () => {
  it("refuses a scoped principal and a BFF scope token everywhere, before validation", async () => {
    const a = await app();
    const scopeToken = await signInternalScopeToken(
      { sub: "oid-1", allowedSourceIds: [SOURCE] },
      SCOPE_SECRET,
    );
    for (const token of [SCOPED, scopeToken]) {
      for (const route of [...READS, ...WRITES]) {
        const res = await a.inject({ ...route, headers: auth(token) });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
      }
    }
    for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
  });

  it("refuses every write to an admin WITHOUT the label capability (403, not 400)", async () => {
    const a = await app();
    for (const token of [ADMIN, PLAIN_ADMIN]) {
      for (const route of WRITES) {
        const res = await a.inject({ ...route, headers: auth(token) });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
        expect(res.json().error.code).toBe("FORBIDDEN");
      }
    }
    for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
  });

  it("lets an admin without the capability read", async () => {
    const a = await app();
    for (const route of READS) {
      db.listPolicyVersions.mockResolvedValue([]);
      const res = await a.inject({ ...route, headers: auth(ADMIN) });
      expect(res.statusCode, route.url).toBe(200);
    }
  });

  it("refuses an unauthenticated call", async () => {
    const a = await app();
    const res = await a.inject({ method: "GET", url: "/admin/labels" });
    expect(res.statusCode).toBe(401);
  });
});

describe("label routes: writes", () => {
  it("creates a label attributed to the actor", async () => {
    db.createLabel.mockResolvedValue({ status: "ok", label: ROW });
    const a = await app();
    const res = await a.inject({
      method: "POST",
      url: "/admin/labels",
      headers: auth(LABEL_ADMIN),
      payload: { name: "Open", rank: 0 },
    });
    expect(res.statusCode).toBe(201);
    expect(db.createLabel.mock.calls[0]![1]).toMatchObject({
      name: "Open",
      createdBy: "labels-ops",
    });
  });

  it("maps a duplicate name to 409", async () => {
    db.createLabel.mockResolvedValue({ status: "conflict", field: "name" });
    const a = await app();
    const res = await a.inject({
      method: "POST",
      url: "/admin/labels",
      headers: auth(LABEL_ADMIN),
      payload: { name: "open", rank: 0 },
    });
    expect(res.statusCode).toBe(409);
  });

  it("rejects a policy allowing a never-allow label with 400 and the violation", async () => {
    db.listLabels.mockResolvedValue([{ ...ROW, name: "Secret" }]);
    const a = await app(["secret"]);
    const res = await a.inject({
      method: "POST",
      url: "/admin/label-policy",
      headers: auth(LABEL_ADMIN),
      payload: {
        allowedLabelIds: [LABEL],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        reason: "try it",
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.violations).toEqual([
      { labelId: LABEL, problem: "never-allow" },
    ]);
    expect(db.appendPolicyVersion).not.toHaveBeenCalled();
  });

  it("appends a policy version and enqueues the sweep on a tightening", async () => {
    db.appendPolicyVersion.mockResolvedValue({
      status: "ok",
      previous: { version: 1, allowedLabelIds: [LABEL, "x"] },
      policy: { version: 2, allowedLabelIds: [LABEL] },
    });
    const a = await app();
    const res = await a.inject({
      method: "POST",
      url: "/admin/label-policy",
      headers: auth(LABEL_ADMIN),
      payload: {
        allowedLabelIds: [LABEL],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        reason: "narrow",
        expectedVersion: 1,
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ tightened: true, sweepEnqueued: true });
    expect(send).toHaveBeenCalledWith(
      "rag.label_sweep",
      expect.objectContaining({ reason: expect.any(String) }),
      expect.anything(),
    );
  });

  it("requires a reason for a policy version", async () => {
    const a = await app();
    const res = await a.inject({
      method: "POST",
      url: "/admin/label-policy",
      headers: auth(LABEL_ADMIN),
      payload: {
        allowedLabelIds: [],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        reason: "  ",
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("DELETE retires (soft) and reports an already-retired label as 409", async () => {
    db.retireLabel.mockResolvedValueOnce({ status: "ok", label: ROW });
    db.retireLabel.mockResolvedValueOnce({ status: "already_retired" });
    const a = await app();
    const del = () =>
      a.inject({
        method: "DELETE",
        url: `/admin/labels/${LABEL}`,
        headers: auth(LABEL_ADMIN),
      });
    expect((await del()).statusCode).toBe(200);
    expect((await del()).statusCode).toBe(409);
    expect(db.retireLabel).toHaveBeenCalledWith({}, LABEL, "labels-ops");
  });

  it("sets a source's label and label source", async () => {
    db.setSourceLabel.mockResolvedValue(true);
    const a = await app();
    const res = await a.inject({
      method: "PUT",
      url: `/admin/sources/${SOURCE}/label`,
      headers: auth(LABEL_ADMIN),
      payload: { labelId: LABEL, labelSource: "file-required" },
    });
    expect(res.statusCode).toBe(200);
    expect(db.setSourceLabel).toHaveBeenCalledWith({}, SOURCE, {
      labelId: LABEL,
      labelSource: "file-required",
    });
  });

  it("rejects an unknown label source value", async () => {
    const a = await app();
    const res = await a.inject({
      method: "PUT",
      url: `/admin/sources/${SOURCE}/label`,
      headers: auth(LABEL_ADMIN),
      payload: { labelId: LABEL, labelSource: "fallback" },
    });
    expect(res.statusCode).toBe(400);
    expect(db.setSourceLabel).not.toHaveBeenCalled();
  });
});
