import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

// ============================================================================
// Protected-term lists (migration 0027), for SCREEN_PROVIDER=protected-terms.
//
// Terms are stored ONLY as keyed hashes (one 128-bit hex hash per normalized
// token, the term-screen/hashed-list@1 representation); the database CHECK
// refuses anything else. Nothing is hard-deleted: lists are retired, replaced
// variants are marked, and every write appends a change row with its actor
// and reason. Every write also bumps `protected_term_catalogue.version` in the
// same transaction, and the row lock it takes serializes writers, so versions
// follow commit order and a screen comparing versions never misses a write.
// Authorization is decided in @rag/services; these functions trust their
// caller.
// ============================================================================

/** Postgres unique_violation. */
const UNIQUE_VIOLATION = "23505";
/** Rows per INSERT when storing variants. */
const INSERT_BATCH = 2000;

export interface ProtectedTermList {
  id: string;
  name: string;
  /** Fingerprint of the key the list's variants were hashed with. */
  keyId: string;
  entryCount: number;
  variantCount: number;
  droppedCount: number;
  createdAt: Date;
  createdBy: string;
  updatedAt: Date | null;
  updatedBy: string | null;
  retiredAt: Date | null;
  retiredBy: string | null;
}

export type ProtectedTermChangeAction =
  "create" | "append" | "replace" | "retire";

export interface ProtectedTermChange {
  id: string;
  listId: string;
  action: ProtectedTermChangeAction;
  keyId: string;
  entries: number;
  dropped: number;
  variants: number;
  actor: string;
  reason: string;
  createdAt: Date;
}

/** One active list as the screen loads it. */
export interface ActiveProtectedTermList {
  id: string;
  keyId: string;
  entries: number;
  dropped: number;
  variants: string[][];
}

/** A consistent snapshot: the catalogue version and every active list. */
export interface ProtectedTermSnapshot {
  /** `protected_term_catalogue.version`, a bigint as a decimal string. */
  version: string;
  lists: ActiveProtectedTermList[];
}

type ListRow = {
  id: string;
  name: string;
  key_id: string;
  entry_count: number;
  variant_count: number;
  dropped_count: number;
  created_at: Date | string;
  created_by: string;
  updated_at: Date | string | null;
  updated_by: string | null;
  retired_at: Date | string | null;
  retired_by: string | null;
};

const date = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));
const dateOrNull = (v: Date | string | null): Date | null =>
  v === null ? null : date(v);

function toList(r: ListRow): ProtectedTermList {
  return {
    id: r.id,
    name: r.name,
    keyId: r.key_id,
    entryCount: Number(r.entry_count),
    variantCount: Number(r.variant_count),
    droppedCount: Number(r.dropped_count),
    createdAt: date(r.created_at),
    createdBy: r.created_by,
    updatedAt: dateOrNull(r.updated_at),
    updatedBy: r.updated_by,
    retiredAt: dateOrNull(r.retired_at),
    retiredBy: r.retired_by,
  };
}

function isUniqueViolation(err: unknown): boolean {
  const e = (err as { cause?: unknown })?.cause ?? err;
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

/** The current catalogue version, a bigint as a decimal string. */
export async function getProtectedTermCatalogueVersion(
  db: Db,
): Promise<string> {
  const r = await db.execute<{ version: string }>(
    sql`SELECT version::text AS version FROM protected_term_catalogue`,
  );
  const version = r.rows[0]?.version;
  if (version === undefined) {
    throw new Error("protected_term_catalogue has no row (migration 0027)");
  }
  return version;
}

/**
 * Every active list's live variants, read in ONE repeatable-read snapshot
 * together with the catalogue version, so the version describes exactly the
 * rows returned.
 */
export async function loadActiveProtectedTerms(
  db: Db,
): Promise<ProtectedTermSnapshot> {
  return db.transaction(
    async (tx) => {
      const version = await getProtectedTermCatalogueVersion(
        tx as unknown as Db,
      );
      const lists = await tx.execute<{
        id: string;
        key_id: string;
        entry_count: number;
        dropped_count: number;
      }>(sql`
        SELECT id, key_id, entry_count, dropped_count
        FROM protected_term_lists
        WHERE retired_at IS NULL
        ORDER BY created_at, id`);
      const variants = await tx.execute<{ list_id: string; tokens: string[] }>(
        sql`
        SELECT v.list_id, v.tokens
        FROM protected_term_variants v
        JOIN protected_term_lists l ON l.id = v.list_id
        WHERE l.retired_at IS NULL AND v.replaced_change_id IS NULL
        ORDER BY v.id`,
      );
      const byList = new Map<string, string[][]>();
      for (const v of variants.rows) {
        const into = byList.get(v.list_id) ?? [];
        into.push(v.tokens);
        byList.set(v.list_id, into);
      }
      return {
        version,
        lists: lists.rows.map((l) => ({
          id: l.id,
          keyId: l.key_id,
          entries: Number(l.entry_count),
          dropped: Number(l.dropped_count),
          variants: byList.get(l.id) ?? [],
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function listProtectedTermLists(
  db: Db,
  opts: { includeRetired?: boolean } = {},
): Promise<ProtectedTermList[]> {
  const r = await db.execute<ListRow>(
    opts.includeRetired
      ? sql`SELECT * FROM protected_term_lists ORDER BY lower(name), created_at`
      : sql`SELECT * FROM protected_term_lists WHERE retired_at IS NULL
            ORDER BY lower(name), created_at`,
  );
  return r.rows.map(toList);
}

export async function getProtectedTermList(
  db: Db,
  id: string,
): Promise<ProtectedTermList | undefined> {
  const r = await db.execute<ListRow>(
    sql`SELECT * FROM protected_term_lists WHERE id = ${id}`,
  );
  return r.rows[0] ? toList(r.rows[0]) : undefined;
}

export async function listProtectedTermChanges(
  db: Db,
  listId: string,
): Promise<ProtectedTermChange[]> {
  const r = await db.execute<{
    id: string;
    list_id: string;
    action: ProtectedTermChangeAction;
    key_id: string;
    entries: number;
    dropped: number;
    variants: number;
    actor: string;
    reason: string;
    created_at: Date | string;
  }>(sql`
    SELECT id::text AS id, list_id, action, key_id, entries, dropped, variants,
           actor, reason, created_at
    FROM protected_term_list_changes WHERE list_id = ${listId} ORDER BY id`);
  return r.rows.map((c) => ({
    id: c.id,
    listId: c.list_id,
    action: c.action,
    keyId: c.key_id,
    entries: Number(c.entries),
    dropped: Number(c.dropped),
    variants: Number(c.variants),
    actor: c.actor,
    reason: c.reason,
    createdAt: date(c.created_at),
  }));
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Bump the catalogue version; the row lock serializes every writer. */
async function bumpVersion(tx: Tx): Promise<void> {
  await tx.execute(sql`
    UPDATE protected_term_catalogue
    SET version = version + 1, updated_at = now()`);
}

async function recordChange(
  tx: Tx,
  c: Omit<ProtectedTermChange, "id" | "createdAt">,
): Promise<string> {
  const r = await tx.execute<{ id: string }>(sql`
    INSERT INTO protected_term_list_changes
      (list_id, action, key_id, entries, dropped, variants, actor, reason)
    VALUES (${c.listId}, ${c.action}, ${c.keyId}, ${c.entries}, ${c.dropped},
            ${c.variants}, ${c.actor}, ${c.reason})
    RETURNING id::text AS id`);
  const id = r.rows[0]?.id;
  if (!id) throw new Error("recordChange: insert returned no row");
  return id;
}

async function lockList(tx: Tx, id: string): Promise<ListRow | undefined> {
  const r = await tx.execute<ListRow>(
    sql`SELECT * FROM protected_term_lists WHERE id = ${id} FOR UPDATE`,
  );
  return r.rows[0];
}

export interface NewProtectedTermList {
  name: string;
  keyId: string;
  actor: string;
  reason: string;
}

/** Create an empty list. `conflict`: an active list has that name (case-insensitively). */
export async function createProtectedTermList(
  db: Db,
  input: NewProtectedTermList,
): Promise<{ status: "ok"; list: ProtectedTermList } | { status: "conflict" }> {
  try {
    return await db.transaction(async (tx) => {
      const r = await tx.execute<ListRow>(sql`
        INSERT INTO protected_term_lists (name, key_id, created_by)
        VALUES (${input.name.trim()}, ${input.keyId}, ${input.actor})
        RETURNING *`);
      const row = r.rows[0];
      if (!row) throw new Error("createProtectedTermList: no row");
      await recordChange(tx, {
        listId: row.id,
        action: "create",
        keyId: input.keyId,
        entries: 0,
        dropped: 0,
        variants: 0,
        actor: input.actor,
        reason: input.reason,
      });
      await bumpVersion(tx);
      return { status: "ok" as const, list: toList(row) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { status: "conflict" };
    throw err;
  }
}

export interface ProtectedTermImport {
  listId: string;
  /** Fingerprint of the key `variants` were hashed with. */
  keyId: string;
  /** `append` adds to the live set; `replace` supersedes it (and re-keys the list). */
  mode: "append" | "replace";
  entries: number;
  dropped: number;
  /** Keyed-hash token sequences. Never plaintext: the CHECK refuses it. */
  variants: readonly (readonly string[])[];
  actor: string;
  reason: string;
}

export type ProtectedTermImportOutcome =
  | { status: "ok"; list: ProtectedTermList; added: number }
  | { status: "not_found" | "retired" | "key_mismatch" };

/**
 * Store hashed variants in a list. A variant already live in the list is not
 * stored twice (`added` counts only new rows). `key_mismatch`: an append
 * whose key differs from the list's; a replace re-keys the list instead.
 */
export async function importProtectedTermVariants(
  db: Db,
  input: ProtectedTermImport,
): Promise<ProtectedTermImportOutcome> {
  return db.transaction(async (tx) => {
    const list = await lockList(tx, input.listId);
    if (!list) return { status: "not_found" as const };
    if (list.retired_at !== null) return { status: "retired" as const };
    if (input.mode === "append" && list.key_id !== input.keyId) {
      return { status: "key_mismatch" as const };
    }
    const changeId = await recordChange(tx, {
      listId: list.id,
      action: input.mode,
      keyId: input.keyId,
      entries: input.entries,
      dropped: input.dropped,
      variants: input.variants.length,
      actor: input.actor,
      reason: input.reason,
    });
    if (input.mode === "replace") {
      await tx.execute(sql`
        UPDATE protected_term_variants SET replaced_change_id = ${changeId}
        WHERE list_id = ${list.id} AND replaced_change_id IS NULL`);
    }
    let added = 0;
    for (let i = 0; i < input.variants.length; i += INSERT_BATCH) {
      const batch = JSON.stringify(input.variants.slice(i, i + INSERT_BATCH));
      const r = await tx.execute<{ n: number }>(sql`
        WITH ins AS (
          INSERT INTO protected_term_variants (list_id, change_id, tokens)
          SELECT ${list.id}, ${changeId},
                 ARRAY(SELECT jsonb_array_elements_text(v))
          FROM jsonb_array_elements(${batch}::jsonb) AS v
          ON CONFLICT (list_id, tokens) WHERE replaced_change_id IS NULL
          DO NOTHING
          RETURNING 1)
        SELECT count(*)::int AS n FROM ins`);
      added += Number(r.rows[0]?.n ?? 0);
    }
    const replace = input.mode === "replace";
    const r = await tx.execute<ListRow>(sql`
      UPDATE protected_term_lists SET
        key_id = ${input.keyId},
        entry_count = ${replace ? sql`0` : sql`entry_count`} + ${input.entries},
        dropped_count = ${replace ? sql`0` : sql`dropped_count`} + ${input.dropped},
        variant_count = (SELECT count(*) FROM protected_term_variants
                         WHERE list_id = ${list.id} AND replaced_change_id IS NULL),
        updated_at = now(),
        updated_by = ${input.actor}
      WHERE id = ${list.id}
      RETURNING *`);
    await bumpVersion(tx);
    return { status: "ok" as const, list: toList(r.rows[0]!), added };
  });
}

/** Retire a list: it stops screening at once. Never un-retired, never deleted. */
export async function retireProtectedTermList(
  db: Db,
  input: { listId: string; actor: string; reason: string },
): Promise<
  | { status: "ok"; list: ProtectedTermList }
  | { status: "not_found" | "retired" }
> {
  return db.transaction(async (tx) => {
    const list = await lockList(tx, input.listId);
    if (!list) return { status: "not_found" as const };
    if (list.retired_at !== null) return { status: "retired" as const };
    await recordChange(tx, {
      listId: list.id,
      action: "retire",
      keyId: list.key_id,
      entries: 0,
      dropped: 0,
      variants: 0,
      actor: input.actor,
      reason: input.reason,
    });
    const r = await tx.execute<ListRow>(sql`
      UPDATE protected_term_lists
      SET retired_at = now(), retired_by = ${input.actor}
      WHERE id = ${list.id}
      RETURNING *`);
    await bumpVersion(tx);
    return { status: "ok" as const, list: toList(r.rows[0]!) };
  });
}
