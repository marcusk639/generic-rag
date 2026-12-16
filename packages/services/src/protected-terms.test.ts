import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal, ProtectedTermHasher } from "@rag/core";
import type { ServiceDeps } from "./deps.js";
import { ProtectedTermsForbiddenError } from "./errors.js";

const db = vi.hoisted(() => ({
  listProtectedTermLists: vi.fn(),
  listProtectedTermChanges: vi.fn(),
  getProtectedTermList: vi.fn(),
  createProtectedTermList: vi.fn(),
  importProtectedTermVariants: vi.fn(),
  retireProtectedTermList: vi.fn(),
}));
vi.mock("@rag/db", () => db);

const svc = await import("./protected-terms.js");

/** Synthetic sentinel term: must never reach the db layer, a log or an outcome. */
const SENTINEL = "Quorvandel Brightspire";
const CSV = `Name\n"${SENTINEL}"\n`;
const KEY_ID = "0123456789abcdef";
const HASHED = [["0".repeat(32), "1".repeat(32)]];
const LIST_ID = "11111111-1111-4111-8111-111111111111";

const listRow = (over: Record<string, unknown> = {}) => ({
  id: LIST_ID,
  name: "Clients",
  keyId: KEY_ID,
  entryCount: 1,
  variantCount: 1,
  droppedCount: 0,
  createdAt: new Date(),
  createdBy: "ops",
  updatedAt: null,
  updatedBy: null,
  retiredAt: null,
  retiredBy: null,
  ...over,
});

const TERMS_ADMIN: Principal = {
  kind: "admin",
  actor: "terms-ops",
  canManageProtectedTerms: true,
};
const PLAIN_ADMIN: Principal = { kind: "admin", actor: "ops" };
const LABEL_ADMIN: Principal = {
  kind: "admin",
  actor: "ops",
  canManageLabels: true,
};
const SCOPED: Principal = {
  kind: "scoped",
  allowedSourceIds: [],
  canManageProtectedTerms: true,
} as Principal;

function hasher(): ProtectedTermHasher & { calls: number } {
  const h = {
    calls: 0,
    keyId: KEY_ID,
    hashCsv: vi.fn((csv: string, columns: readonly string[]) => {
      h.calls++;
      const missingColumns = columns.filter(
        (c) => c !== "Name" && c !== "Client",
      );
      if (missingColumns.length > 0) {
        return { entries: 0, dropped: 0, variants: [], missingColumns };
      }
      return csv.includes(SENTINEL) && columns.includes("Name")
        ? { entries: 1, dropped: 0, variants: HASHED, missingColumns: [] }
        : { entries: 0, dropped: 0, variants: [], missingColumns: [] };
    }),
  };
  return h;
}

function deps(withHasher = true) {
  const lines: unknown[] = [];
  const rec = (...a: unknown[]) => lines.push(a);
  const h = hasher();
  return {
    lines,
    hasher: h,
    deps: {
      db: {},
      logger: { info: rec, warn: rec, error: rec },
      protectedTermHasher: withHasher ? h : null,
    } as unknown as ServiceDeps,
  };
}

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
});

describe("protected-term lists: authorization", () => {
  it("reads need an admin; a scoped principal is refused before any read", async () => {
    const { deps: d } = deps();
    db.listProtectedTermLists.mockResolvedValue([listRow()]);
    await expect(svc.listProtectedTermLists(d, SCOPED)).rejects.toThrow(
      ProtectedTermsForbiddenError,
    );
    await expect(svc.listProtectedTermLists(d, null)).rejects.toThrow(
      ProtectedTermsForbiddenError,
    );
    expect(db.listProtectedTermLists).not.toHaveBeenCalled();
    expect(await svc.listProtectedTermLists(d, PLAIN_ADMIN)).toHaveLength(1);
  });

  it("writes need the protected-terms capability, refused before hashing or any write", async () => {
    for (const who of [PLAIN_ADMIN, LABEL_ADMIN, SCOPED, null]) {
      const { deps: d, hasher: h } = deps();
      await expect(
        svc.importProtectedTerms(d, who, LIST_ID, {
          csv: CSV,
          columns: ["Name"],
          mode: "append",
          reason: "r",
        }),
      ).rejects.toThrow(ProtectedTermsForbiddenError);
      await expect(
        svc.createProtectedTermList(d, who, { name: "x", reason: "r" }),
      ).rejects.toThrow(ProtectedTermsForbiddenError);
      await expect(
        svc.retireProtectedTermList(d, who, LIST_ID, { reason: "r" }),
      ).rejects.toThrow(ProtectedTermsForbiddenError);
      expect(h.calls).toBe(0);
    }
    expect(db.importProtectedTermVariants).not.toHaveBeenCalled();
    expect(db.createProtectedTermList).not.toHaveBeenCalled();
    expect(db.retireProtectedTermList).not.toHaveBeenCalled();
  });

  it("an admin flagged capable but without an actor is refused", async () => {
    const { deps: d } = deps();
    await expect(
      svc.createProtectedTermList(
        d,
        { kind: "admin", canManageProtectedTerms: true },
        { name: "x", reason: "r" },
      ),
    ).rejects.toThrow(ProtectedTermsForbiddenError);
  });
});

describe("protected-term lists: writes", () => {
  it("creates a list under the configured key id, attributed and with its reason", async () => {
    const { deps: d } = deps();
    db.createProtectedTermList.mockResolvedValue({
      status: "ok",
      list: listRow({ entryCount: 0, variantCount: 0 }),
    });
    const out = await svc.createProtectedTermList(d, TERMS_ADMIN, {
      name: "Clients",
      reason: "initial",
    });
    expect(out.status).toBe("ok");
    expect(db.createProtectedTermList).toHaveBeenCalledWith(d.db, {
      name: "Clients",
      keyId: KEY_ID,
      actor: "terms-ops",
      reason: "initial",
    });
  });

  it("hashes the CSV and stores only hashes, never the plaintext", async () => {
    const { deps: d, lines } = deps();
    db.importProtectedTermVariants.mockResolvedValue({
      status: "ok",
      list: listRow(),
      added: 1,
    });
    const out = await svc.importProtectedTerms(d, TERMS_ADMIN, LIST_ID, {
      csv: CSV,
      columns: ["Name"],
      mode: "replace",
      reason: "refresh",
    });
    expect(out).toMatchObject({
      status: "ok",
      entries: 1,
      dropped: 0,
      added: 1,
    });
    const stored = db.importProtectedTermVariants.mock.calls[0]![1];
    expect(stored).toEqual({
      listId: LIST_ID,
      keyId: KEY_ID,
      mode: "replace",
      entries: 1,
      dropped: 0,
      variants: HASHED,
      actor: "terms-ops",
      reason: "refresh",
    });
    for (const seen of [stored, out, lines]) {
      expect(JSON.stringify(seen)).not.toContain(SENTINEL);
      expect(JSON.stringify(seen).toLowerCase()).not.toContain("quorvandel");
    }
    expect(JSON.stringify(lines)).toContain("protected_terms.imported");
  });

  it("refuses an import that yields no term (e.g. an unmapped column), storing nothing", async () => {
    const { deps: d } = deps();
    expect(
      await svc.importProtectedTerms(d, TERMS_ADMIN, LIST_ID, {
        csv: CSV,
        columns: ["Client"],
        mode: "append",
        reason: "r",
      }),
    ).toEqual({ status: "no_terms" });
    expect(db.importProtectedTermVariants).not.toHaveBeenCalled();
  });

  it("refuses an import naming a column the CSV lacks, before anything is stored or replaced", async () => {
    const { deps: d } = deps();
    expect(
      await svc.importProtectedTerms(d, TERMS_ADMIN, LIST_ID, {
        csv: CSV,
        columns: ["Name", "Codename"],
        mode: "replace",
        reason: "r",
      }),
    ).toEqual({ status: "missing_columns", columns: ["Codename"] });
    expect(db.importProtectedTermVariants).not.toHaveBeenCalled();
  });

  it("a storage failure is rethrown with a fixed message: no hash, actor or reason rides along", async () => {
    const { deps: d, lines } = deps();
    const driverError = Object.assign(
      new Error(
        `insert failed: params ${HASHED[0]!.join(",")} terms-ops refresh`,
      ),
      { cause: { detail: HASHED[0]!.join(",") } },
    );
    db.importProtectedTermVariants.mockRejectedValueOnce(driverError);
    const err = await svc
      .importProtectedTerms(d, TERMS_ADMIN, LIST_ID, {
        csv: CSV,
        columns: ["Name"],
        mode: "append",
        reason: "refresh",
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toMatch(/could not be stored/);
    expect((err as Error).cause).toBeUndefined();
    expect(String(err)).not.toContain(HASHED[0]![0]);
    expect(JSON.stringify(lines)).not.toContain(HASHED[0]![0]);
    expect(JSON.stringify(lines)).toContain("protected_terms.store_failed");
  });

  it("refuses writes when the provider is not protected-terms (no key)", async () => {
    const { deps: d } = deps(false);
    expect(
      await svc.createProtectedTermList(d, TERMS_ADMIN, {
        name: "x",
        reason: "r",
      }),
    ).toEqual({ status: "not_enabled" });
    expect(
      await svc.importProtectedTerms(d, TERMS_ADMIN, LIST_ID, {
        csv: CSV,
        columns: ["Name"],
        mode: "append",
        reason: "r",
      }),
    ).toEqual({ status: "not_enabled" });
    expect(db.createProtectedTermList).not.toHaveBeenCalled();
  });

  it("passes the store's refusals through", async () => {
    const { deps: d } = deps();
    for (const status of ["not_found", "retired", "key_mismatch"] as const) {
      db.importProtectedTermVariants.mockResolvedValueOnce({ status });
      expect(
        await svc.importProtectedTerms(d, TERMS_ADMIN, LIST_ID, {
          csv: CSV,
          columns: ["Name"],
          mode: "append",
          reason: "r",
        }),
      ).toEqual({ status });
    }
  });

  it("retires with actor and reason", async () => {
    const { deps: d } = deps();
    db.retireProtectedTermList.mockResolvedValue({
      status: "ok",
      list: listRow({ retiredAt: new Date(), retiredBy: "terms-ops" }),
    });
    const out = await svc.retireProtectedTermList(d, TERMS_ADMIN, LIST_ID, {
      reason: "obsolete",
    });
    expect(out.status).toBe("ok");
    expect(db.retireProtectedTermList).toHaveBeenCalledWith(d.db, {
      listId: LIST_ID,
      actor: "terms-ops",
      reason: "obsolete",
    });
  });

  it("retiring works without a key (the provider may have been switched off)", async () => {
    const { deps: d } = deps(false);
    db.retireProtectedTermList.mockResolvedValue({
      status: "ok",
      list: listRow({ retiredAt: new Date() }),
    });
    expect(
      (
        await svc.retireProtectedTermList(d, TERMS_ADMIN, LIST_ID, {
          reason: "r",
        })
      ).status,
    ).toBe("ok");
  });
});

describe("protected-term lists: reads are metadata only", () => {
  it("shows the key fingerprint only to holders of the capability", async () => {
    const { deps: d } = deps();
    db.listProtectedTermLists.mockResolvedValue([listRow()]);
    const plain = await svc.listProtectedTermLists(d, PLAIN_ADMIN);
    expect(plain[0]).not.toHaveProperty("keyId");
    expect(plain[0]?.keyMatchesConfigured).toBe(true);
    const capable = await svc.listProtectedTermLists(d, TERMS_ADMIN);
    expect(capable[0]?.keyId).toBe(KEY_ID);

    db.getProtectedTermList.mockResolvedValue(listRow());
    db.listProtectedTermChanges.mockResolvedValue([
      { id: "1", action: "create", keyId: KEY_ID, actor: "a", reason: "r" },
    ]);
    const history = await svc.getProtectedTermListHistory(
      d,
      PLAIN_ADMIN,
      LIST_ID,
    );
    if (history.status !== "ok") throw new Error();
    expect(history.list).not.toHaveProperty("keyId");
    expect(history.changes[0]).not.toHaveProperty("keyId");
    const capableHistory = await svc.getProtectedTermListHistory(
      d,
      TERMS_ADMIN,
      LIST_ID,
    );
    if (capableHistory.status !== "ok") throw new Error();
    expect(capableHistory.changes[0]).toHaveProperty("keyId", KEY_ID);
  });

  it("reports whether each list matches the configured key", async () => {
    const { deps: d } = deps();
    db.listProtectedTermLists.mockResolvedValue([
      listRow(),
      listRow({ id: "x", keyId: "fedcba9876543210" }),
    ]);
    const lists = await svc.listProtectedTermLists(d, TERMS_ADMIN);
    expect(lists.map((l) => l.keyMatchesConfigured)).toEqual([true, false]);
    expect(Object.keys(lists[0]!).sort()).toEqual(
      [
        "createdAt",
        "createdBy",
        "droppedCount",
        "entryCount",
        "id",
        "keyId",
        "keyMatchesConfigured",
        "name",
        "retiredAt",
        "retiredBy",
        "updatedAt",
        "updatedBy",
        "variantCount",
      ].sort(),
    );
  });

  it("history: unknown list is not_found; known list returns its change rows", async () => {
    const { deps: d } = deps();
    db.getProtectedTermList.mockResolvedValueOnce(undefined);
    expect(
      await svc.getProtectedTermListHistory(d, PLAIN_ADMIN, LIST_ID),
    ).toEqual({ status: "not_found" });
    db.getProtectedTermList.mockResolvedValueOnce(listRow());
    db.listProtectedTermChanges.mockResolvedValueOnce([{ id: "1" }]);
    expect(
      await svc.getProtectedTermListHistory(d, PLAIN_ADMIN, LIST_ID),
    ).toMatchObject({ status: "ok", changes: [{ id: "1" }] });
  });
});
