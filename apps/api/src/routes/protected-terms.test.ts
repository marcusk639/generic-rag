import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import type { FastifyInstance } from "fastify";
import { createProtectedTermHasher, type CoreDeps } from "@rag/runtime";

const db = vi.hoisted(() => ({
  listProtectedTermLists: vi.fn(),
  listProtectedTermChanges: vi.fn(),
  getProtectedTermList: vi.fn(),
  createProtectedTermList: vi.fn(),
  importProtectedTermVariants: vi.fn(),
  retireProtectedTermList: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  ...db,
}));

const { buildServer } = await import("../server.js");

const TERMS_ADMIN = "terms-admin-token-aaaaaaaaa";
const ADMIN = "admin-token-bbbbbbbbbbbbbbbb";
const SCOPED = "scoped-token-dddddddddddddd";
const LIST = "11111111-1111-4111-8111-111111111111";
/** Synthetic sentinel term: must never reach a log line, a response or the db layer. */
const SENTINEL = "Quorvandel Brightspire";
const SENTINEL_RE = /quorvandel|brightspire/i;

const config = {
  api: {
    tokens: [],
    principals: [
      {
        token: TERMS_ADMIN,
        allowedSourceIds: [],
        isAdmin: true,
        canManageProtectedTerms: true,
        label: "terms-ops",
      },
      { token: ADMIN, allowedSourceIds: [], isAdmin: true, label: "ops" },
      { token: SCOPED, allowedSourceIds: [], label: "scoped" },
    ],
  },
  auth: { provider: "composite" },
  retrieval: { defaultTopK: 4 },
  sensitivePatternSets: ["us-identifiers"],
} as unknown as Config;

const hasher = createProtectedTermHasher(
  createHash("sha256").update("api-pt-key").digest("hex"),
);

let logged = "";

async function app(withHasher = true): Promise<FastifyInstance> {
  logged = "";
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logged += String(chunk);
      cb();
    },
  });
  const logger = pino({ level: "trace" }, sink);
  const deps = {
    db: {} as CoreDeps["db"],
    queue: {} as CoreDeps["queue"],
    retriever: {} as CoreDeps["retriever"],
    embedder: { name: "e", model: "m" } as CoreDeps["embedder"],
    generator: null,
    objectStore: null,
    neverAllowLabels: [],
    protectedTermHasher: withHasher ? hasher : null,
    logger,
    close: async () => {},
  } as unknown as CoreDeps;
  const a = await buildServer({ config, logger, deps });
  await a.ready();
  return a;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const ROW = {
  id: LIST,
  name: "Clients",
  keyId: hasher.keyId,
  entryCount: 1,
  variantCount: 2,
  droppedCount: 0,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  createdBy: "terms-ops",
  updatedAt: null,
  updatedBy: null,
  retiredAt: null,
  retiredBy: null,
};

const BOUNDARY = "----pt-test-boundary";
function multipart(
  fields: Record<string, string>,
  file?: { content: string; name?: string },
) {
  const parts = Object.entries(fields).map(
    ([k, v]) =>
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
  );
  if (file) {
    parts.push(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name ?? "terms.csv"}"\r\nContent-Type: text/csv\r\n\r\n${file.content}\r\n`,
    );
  }
  return {
    payload: parts.join("") + `--${BOUNDARY}--\r\n`,
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

const CSV = `Client Name,Notes\n"${SENTINEL}",x\n"Quillfeather, Avery",y\n`;

async function importAs(
  a: FastifyInstance,
  token: string,
  fields: Record<string, string>,
  csv: string | null = CSV,
) {
  const body = multipart(fields, csv === null ? undefined : { content: csv });
  return a.inject({
    method: "POST",
    url: `/admin/protected-term-lists/${LIST}/import`,
    headers: { ...auth(token), ...body.headers },
    payload: body.payload,
  });
}

const GOOD = { columns: "Client Name", mode: "append", reason: "initial load" };

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
});

describe("protected-term list routes", () => {
  it("an admin reads metadata only; a scoped token is refused", async () => {
    const a = await app();
    db.listProtectedTermLists.mockResolvedValue([ROW]);
    const ok = await a.inject({
      method: "GET",
      url: "/admin/protected-term-lists",
      headers: auth(ADMIN),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().lists[0]).toMatchObject({
      id: LIST,
      name: "Clients",
      entryCount: 1,
      keyMatchesConfigured: true,
    });
    // The key fingerprint is for the capability holder only.
    expect(ok.json().lists[0]).not.toHaveProperty("keyId");
    const capable = await a.inject({
      method: "GET",
      url: "/admin/protected-term-lists",
      headers: auth(TERMS_ADMIN),
    });
    expect(capable.json().lists[0].keyId).toBe(hasher.keyId);
    const scoped = await a.inject({
      method: "GET",
      url: "/admin/protected-term-lists",
      headers: auth(SCOPED),
    });
    expect(scoped.statusCode).toBe(403);
  });

  it("imports a CSV: only hashes reach the db layer, and no term is logged or returned", async () => {
    const a = await app();
    db.importProtectedTermVariants.mockImplementation(
      async (_db: unknown, input: { variants: string[][] }) => ({
        status: "ok",
        list: { ...ROW, variantCount: input.variants.length },
        added: input.variants.length,
      }),
    );
    const res = await importAs(a, TERMS_ADMIN, GOOD);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ entries: 2, dropped: 0 });
    const stored = db.importProtectedTermVariants.mock.calls[0]![1];
    expect(stored).toMatchObject({
      listId: LIST,
      keyId: hasher.keyId,
      mode: "append",
      actor: "terms-ops",
      reason: "initial load",
    });
    for (const v of stored.variants as string[][]) {
      for (const t of v) expect(t).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(JSON.stringify(stored)).not.toMatch(SENTINEL_RE);
    expect(res.body).not.toMatch(SENTINEL_RE);
    expect(logged).toContain("protected_terms.imported");
    expect(logged).not.toMatch(SENTINEL_RE);
  });

  it("refusals never echo the CSV: unmapped column, bad fields, non-UTF-8, missing file", async () => {
    const a = await app();
    const cases: [Record<string, string>, string | null, number][] = [
      [{ ...GOOD, columns: "Nope" }, CSV, 400],
      [{ ...GOOD, mode: "merge" }, CSV, 400],
      [{ ...GOOD, reason: "" }, CSV, 400],
      [{ columns: "", mode: "append", reason: "r" }, CSV, 400],
      [GOOD, null, 400],
    ];
    for (const [fields, csv, status] of cases) {
      const res = await importAs(a, TERMS_ADMIN, fields, csv);
      expect(res.statusCode, JSON.stringify(fields)).toBe(status);
      expect(res.body).not.toMatch(SENTINEL_RE);
    }
    const bad = multipart(GOOD);
    const raw = Buffer.concat([
      Buffer.from(bad.payload.replace(/--\r\n$/, "")),
      Buffer.from(
        `\r\nContent-Disposition: form-data; name="file"; filename="t.csv"\r\nContent-Type: text/csv\r\n\r\n`,
      ),
      Buffer.from([0xff, 0xfe, 0x51, 0x75, 0x6f, 0x72]),
      Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
    ]);
    const nonUtf8 = await a.inject({
      method: "POST",
      url: `/admin/protected-term-lists/${LIST}/import`,
      headers: { ...auth(TERMS_ADMIN), ...bad.headers },
      payload: raw,
    });
    expect(nonUtf8.statusCode).toBe(400);
    expect(db.importProtectedTermVariants).not.toHaveBeenCalled();
    expect(logged).not.toMatch(SENTINEL_RE);
  });

  it("refuses a column missing from the CSV header, naming it, before anything is stored", async () => {
    const a = await app();
    const res = await importAs(a, TERMS_ADMIN, {
      ...GOOD,
      columns: "Client Name,Codename",
      mode: "replace",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain("Codename");
    expect(res.body).not.toMatch(SENTINEL_RE);
    expect(db.importProtectedTermVariants).not.toHaveBeenCalled();
  });

  it("a name too long to be a name is dropped, not a 500, and no hash is logged", async () => {
    const a = await app();
    const stored: string[][] = [];
    db.importProtectedTermVariants.mockImplementation(
      async (_db: unknown, input: { variants: string[][] }) => {
        stored.push(...input.variants);
        return {
          status: "ok",
          list: { ...ROW, variantCount: input.variants.length },
          added: input.variants.length,
        };
      },
    );
    const long = Array.from({ length: 70 }, (_, i) => `Word${i}x`).join(" ");
    const res = await importAs(
      a,
      TERMS_ADMIN,
      GOOD,
      `Client Name\n"${long}"\n"${SENTINEL}"\n`,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ entries: 2, dropped: 1 });
    for (const v of stored) expect(v.length).toBeLessThanOrEqual(64);
    for (const v of stored) for (const t of v) expect(logged).not.toContain(t);
  });

  it("a storage failure is a 500 with fixed text, and no hash, actor or reason is logged", async () => {
    const a = await app();
    let hashes: string[] = [];
    db.importProtectedTermVariants.mockImplementation(
      async (_db: unknown, input: { variants: string[][] }) => {
        hashes = input.variants.flat();
        throw Object.assign(
          new Error(
            `Failed query: insert ... params: ${hashes.join(",")},terms-ops,initial load`,
          ),
          { cause: { detail: hashes.join(",") } },
        );
      },
    );
    const res = await importAs(a, TERMS_ADMIN, GOOD);
    expect(res.statusCode).toBe(500);
    expect(hashes.length).toBeGreaterThan(0);
    for (const t of hashes) {
      expect(logged).not.toContain(t);
      expect(res.body).not.toContain(t);
    }
    expect(logged).not.toContain("initial load");
    expect(logged).not.toMatch(SENTINEL_RE);
  });

  it("an admin without the capability cannot write, and its body is never read", async () => {
    const a = await app();
    const res = await importAs(a, ADMIN, GOOD);
    expect(res.statusCode).toBe(403);
    const create = await a.inject({
      method: "POST",
      url: "/admin/protected-term-lists",
      headers: auth(ADMIN),
      payload: { name: "x", reason: "r" },
    });
    expect(create.statusCode).toBe(403);
    const retire = await a.inject({
      method: "POST",
      url: `/admin/protected-term-lists/${LIST}/retire`,
      headers: auth(ADMIN),
      payload: { reason: "r" },
    });
    expect(retire.statusCode).toBe(403);
    expect(db.importProtectedTermVariants).not.toHaveBeenCalled();
    expect(db.createProtectedTermList).not.toHaveBeenCalled();
    expect(db.retireProtectedTermList).not.toHaveBeenCalled();
    expect(logged).not.toMatch(SENTINEL_RE);
  });

  it("maps outcomes to statuses", async () => {
    const a = await app();
    const cases: [string, number][] = [
      ["not_found", 404],
      ["retired", 409],
      ["key_mismatch", 409],
    ];
    for (const [status, code] of cases) {
      db.importProtectedTermVariants.mockResolvedValueOnce({ status });
      expect((await importAs(a, TERMS_ADMIN, GOOD)).statusCode, status).toBe(
        code,
      );
    }
    db.createProtectedTermList.mockResolvedValueOnce({ status: "conflict" });
    expect(
      (
        await a.inject({
          method: "POST",
          url: "/admin/protected-term-lists",
          headers: auth(TERMS_ADMIN),
          payload: { name: "Clients", reason: "r" },
        })
      ).statusCode,
    ).toBe(409);
    db.createProtectedTermList.mockResolvedValueOnce({
      status: "ok",
      list: ROW,
    });
    const created = await a.inject({
      method: "POST",
      url: "/admin/protected-term-lists",
      headers: auth(TERMS_ADMIN),
      payload: { name: "Clients", reason: "r" },
    });
    expect(created.statusCode).toBe(201);
    db.retireProtectedTermList.mockResolvedValueOnce({
      status: "ok",
      list: { ...ROW, retiredAt: new Date(), retiredBy: "terms-ops" },
    });
    const retired = await a.inject({
      method: "POST",
      url: `/admin/protected-term-lists/${LIST}/retire`,
      headers: auth(TERMS_ADMIN),
      payload: { reason: "obsolete" },
    });
    expect(retired.statusCode).toBe(200);
    expect(db.retireProtectedTermList).toHaveBeenCalledWith(expect.anything(), {
      listId: LIST,
      actor: "terms-ops",
      reason: "obsolete",
    });
  });

  it("writes need the provider: 409 without a configured key", async () => {
    const a = await app(false);
    expect((await importAs(a, TERMS_ADMIN, GOOD)).statusCode).toBe(409);
    const create = await a.inject({
      method: "POST",
      url: "/admin/protected-term-lists",
      headers: auth(TERMS_ADMIN),
      payload: { name: "x", reason: "r" },
    });
    expect(create.statusCode).toBe(409);
  });

  it("returns a list's change history as metadata", async () => {
    const a = await app();
    db.getProtectedTermList.mockResolvedValue(ROW);
    db.listProtectedTermChanges.mockResolvedValue([
      {
        id: "1",
        listId: LIST,
        action: "create",
        keyId: hasher.keyId,
        entries: 0,
        dropped: 0,
        variants: 0,
        actor: "terms-ops",
        reason: "r",
        createdAt: new Date(),
      },
    ]);
    const res = await a.inject({
      method: "GET",
      url: `/admin/protected-term-lists/${LIST}/changes`,
      headers: auth(ADMIN),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().changes).toHaveLength(1);
  });
});
