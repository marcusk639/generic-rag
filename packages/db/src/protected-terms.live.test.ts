import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createDb, type Db } from "./client.js";
import { applyMigrations } from "./migrate.js";
import {
  createProtectedTermList,
  getProtectedTermCatalogueVersion,
  importProtectedTermVariants,
  listProtectedTermChanges,
  listProtectedTermLists,
  loadActiveProtectedTerms,
  retireProtectedTermList,
} from "./protected-terms.js";

/**
 * DB-backed: the hashed-only CHECK, the partial unique indexes and the
 * catalogue version are Postgres behaviour. Skipped without
 * TEST_DATABASE_URL. Runs in a database of its own (the catalogue version is
 * global state).
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const KEY_A = "0123456789abcdef";
const KEY_B = "fedcba9876543210";
/** A fake keyed hash: 32 lowercase hex digits. */
const h = (n: number) => n.toString(16).padStart(32, "0");

maybe("protected-term lists (live Postgres)", () => {
  const dbName = `pterms_live_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new globalThis.URL(URL!);
    url.pathname = `/${dbName}`;
    await applyMigrations(url.toString());
    ({ db, close } = createDb(url.toString()));
  });

  afterAll(async () => {
    await close?.();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const create = async (name: string, keyId = KEY_A) => {
    const r = await createProtectedTermList(db, {
      name,
      keyId,
      actor: "tester",
      reason: "test",
    });
    if (r.status !== "ok") throw new Error(`list ${name}: ${r.status}`);
    return r.list;
  };

  const put = (
    listId: string,
    mode: "append" | "replace",
    variants: string[][],
    keyId = KEY_A,
  ) =>
    importProtectedTermVariants(db, {
      listId,
      keyId,
      mode,
      entries: variants.length,
      dropped: 0,
      variants,
      actor: "importer",
      reason: `${mode} test`,
    });

  it("starts empty at version 0", async () => {
    expect(await getProtectedTermCatalogueVersion(db)).toBe("0");
    expect(await loadActiveProtectedTerms(db)).toEqual({
      version: "0",
      lists: [],
    });
  });

  it("bumps the version on every write and loads only live variants of active lists", async () => {
    const before = BigInt(await getProtectedTermCatalogueVersion(db));
    const list = await create("Clients");
    expect(list).toMatchObject({
      name: "Clients",
      keyId: KEY_A,
      entryCount: 0,
      variantCount: 0,
      createdBy: "tester",
      retiredAt: null,
    });
    const v1 = BigInt(await getProtectedTermCatalogueVersion(db));
    expect(v1).toBe(before + 1n);

    const out = await put(list.id, "append", [[h(1), h(2)], [h(3)]]);
    expect(out).toMatchObject({ status: "ok", added: 2 });
    if (out.status !== "ok") throw new Error();
    expect(out.list).toMatchObject({ entryCount: 2, variantCount: 2 });
    expect(BigInt(await getProtectedTermCatalogueVersion(db))).toBe(v1 + 1n);

    // Re-importing the same variants adds nothing.
    const again = await put(list.id, "append", [[h(1), h(2)]]);
    expect(again).toMatchObject({ status: "ok", added: 0 });

    const loaded = await loadActiveProtectedTerms(db);
    expect(loaded.version).toBe(await getProtectedTermCatalogueVersion(db));
    const mine = loaded.lists.find((l) => l.id === list.id);
    expect(mine?.keyId).toBe(KEY_A);
    expect(mine?.variants.map((v) => v.join(" ")).sort()).toEqual(
      [`${h(1)} ${h(2)}`, h(3)].sort(),
    );
  });

  it("replace supersedes the live set but keeps the old rows, and re-keys the list", async () => {
    const list = await create("Projects");
    await put(list.id, "append", [[h(10)], [h(11)]]);
    const out = await put(list.id, "replace", [[h(12)]], KEY_B);
    expect(out).toMatchObject({ status: "ok", added: 1 });
    if (out.status !== "ok") throw new Error();
    expect(out.list).toMatchObject({
      keyId: KEY_B,
      entryCount: 1,
      variantCount: 1,
    });
    const loaded = await loadActiveProtectedTerms(db);
    expect(loaded.lists.find((l) => l.id === list.id)?.variants).toEqual([
      [h(12)],
    ]);
    const rows = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM protected_term_variants WHERE list_id = ${list.id}`,
    );
    expect(rows.rows[0]?.n).toBe("3");
  });

  it("refuses to append under a different key id", async () => {
    const list = await create("Keyed");
    await put(list.id, "append", [[h(20)]]);
    expect(await put(list.id, "append", [[h(21)]], KEY_B)).toEqual({
      status: "key_mismatch",
    });
  });

  it("refuses unknown and retired lists, and drops a retired list from the load", async () => {
    expect(await put(randomUUID(), "append", [[h(30)]])).toEqual({
      status: "not_found",
    });
    const list = await create("Old");
    await put(list.id, "append", [[h(31)]]);
    const retired = await retireProtectedTermList(db, {
      listId: list.id,
      actor: "retirer",
      reason: "obsolete",
    });
    expect(retired).toMatchObject({
      status: "ok",
      list: { retiredBy: "retirer" },
    });
    expect(
      await retireProtectedTermList(db, {
        listId: list.id,
        actor: "retirer",
        reason: "again",
      }),
    ).toEqual({ status: "retired" });
    expect(await put(list.id, "append", [[h(32)]])).toEqual({
      status: "retired",
    });
    const loaded = await loadActiveProtectedTerms(db);
    expect(loaded.lists.some((l) => l.id === list.id)).toBe(false);
    expect(
      (await listProtectedTermLists(db)).some((l) => l.id === list.id),
    ).toBe(false);
    expect(
      (await listProtectedTermLists(db, { includeRetired: true })).some(
        (l) => l.id === list.id,
      ),
    ).toBe(true);
  });

  it("active names are unique case-insensitively; a retired name can be reused", async () => {
    const list = await create("Vendors");
    expect(
      await createProtectedTermList(db, {
        name: " vendors ",
        keyId: KEY_A,
        actor: "t",
        reason: "dup",
      }),
    ).toEqual({ status: "conflict" });
    await retireProtectedTermList(db, {
      listId: list.id,
      actor: "t",
      reason: "reuse the name",
    });
    await create("VENDORS");
  });

  it("records every write with its actor and reason", async () => {
    const list = await create("Audited");
    await put(list.id, "append", [[h(40)]]);
    await put(list.id, "replace", [[h(41)]]);
    await retireProtectedTermList(db, {
      listId: list.id,
      actor: "retirer",
      reason: "done",
    });
    const changes = await listProtectedTermChanges(db, list.id);
    expect(
      changes.map((c) => [c.action, c.actor, c.reason, c.variants]),
    ).toEqual([
      ["create", "tester", "test", 0],
      ["append", "importer", "append test", 1],
      ["replace", "importer", "replace test", 1],
      ["retire", "retirer", "done", 0],
    ]);
  });

  it("the database refuses a token that is not a keyed hash", async () => {
    const list = await create("Guarded");
    await expect(
      put(list.id, "append", [["plaintext-term"]]),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`
        INSERT INTO protected_term_variants (list_id, change_id, tokens)
        SELECT ${list.id}, max(id), ARRAY['Avery']
        FROM protected_term_list_changes`),
    ).rejects.toThrow();
  });

  it("concurrent writes each get a distinct, increasing version", async () => {
    const lists = await Promise.all(
      [1, 2, 3, 4].map((i) => create(`Concurrent ${i}`)),
    );
    expect(new Set(lists.map((l) => l.id)).size).toBe(4);
    const loaded = await loadActiveProtectedTerms(db);
    const changes = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM protected_term_list_changes`,
    );
    expect(loaded.version).toBe(changes.rows[0]?.n);
  });
});
