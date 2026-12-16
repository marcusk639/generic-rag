import {
  canManageProtectedTerms,
  type Principal,
  type ProtectedTermHasher,
} from "@rag/core";
import {
  createProtectedTermList as dbCreateList,
  getProtectedTermList,
  importProtectedTermVariants,
  listProtectedTermChanges,
  listProtectedTermLists as dbListLists,
  retireProtectedTermList as dbRetireList,
  type ProtectedTermChange,
  type ProtectedTermList,
} from "@rag/db";
import type { ServiceDeps } from "./deps.js";
import { ProtectedTermsForbiddenError } from "./errors.js";

/**
 * Protected-term list administration (SCREEN_PROVIDER=protected-terms),
 * shared by every transport. Authorization is decided HERE, before any
 * hashing or database access:
 *
 *  - reading list metadata needs an admin principal;
 *  - every write needs the separate `canManageProtectedTerms` capability,
 *    which a non-admin can never hold, plus an `actor` to attribute it to.
 *
 * Plaintext terms exist only inside `importProtectedTerms`: the CSV goes
 * straight to the runtime's hasher (SCREEN_LIST_KEY), and only keyed hashes
 * reach the database. No outcome, log line or error carries a term; reads
 * return metadata (name, counts, key id, actors, times) only. Every write
 * records its actor and reason in the list's append-only change history.
 */

type Deps = Pick<ServiceDeps, "db" | "logger"> & {
  protectedTermHasher?: ProtectedTermHasher | null;
};

/** At most this many name variants per import (a runaway export, not a list). */
export const MAX_IMPORT_VARIANTS = 500_000;

function requireReader(principal: Principal | null): void {
  if (principal?.kind !== "admin") throw new ProtectedTermsForbiddenError();
}

function requireWriter(principal: Principal | null): string {
  if (!canManageProtectedTerms(principal) || !principal?.actor) {
    throw new ProtectedTermsForbiddenError();
  }
  return principal.actor;
}

export interface ProtectedTermListView extends Omit<
  ProtectedTermList,
  "keyId"
> {
  /**
   * Fingerprint of the key the list was hashed with. Shown only to a holder
   * of `canManageProtectedTerms`: it is a check value for the key, and the
   * other admins have no use for it.
   */
  keyId?: string;
  /**
   * Whether the list was hashed with the configured SCREEN_LIST_KEY. Null
   * when no key is configured (the provider is not protected-terms). An
   * active list that does not match stops the screen from loading.
   */
  keyMatchesConfigured: boolean | null;
}

function view(
  deps: Deps,
  principal: Principal | null,
  list: ProtectedTermList,
): ProtectedTermListView {
  const { keyId, ...rest } = list;
  return {
    ...rest,
    ...(canManageProtectedTerms(principal) ? { keyId } : {}),
    keyMatchesConfigured: deps.protectedTermHasher
      ? keyId === deps.protectedTermHasher.keyId
      : null,
  };
}

export type ProtectedTermChangeView = Omit<ProtectedTermChange, "keyId"> & {
  keyId?: string;
};

function changeView(
  principal: Principal | null,
  change: ProtectedTermChange,
): ProtectedTermChangeView {
  if (canManageProtectedTerms(principal)) return change;
  const { keyId: _keyId, ...rest } = change;
  return rest;
}

export async function listProtectedTermLists(
  deps: Deps,
  principal: Principal | null,
  opts: { includeRetired?: boolean } = {},
): Promise<ProtectedTermListView[]> {
  requireReader(principal);
  return (await dbListLists(deps.db, opts)).map((l) =>
    view(deps, principal, l),
  );
}

export async function getProtectedTermListHistory(
  deps: Deps,
  principal: Principal | null,
  listId: string,
): Promise<
  | {
      status: "ok";
      list: ProtectedTermListView;
      changes: ProtectedTermChangeView[];
    }
  | { status: "not_found" }
> {
  requireReader(principal);
  const list = await getProtectedTermList(deps.db, listId);
  if (!list) return { status: "not_found" };
  return {
    status: "ok",
    list: view(deps, principal, list),
    changes: (await listProtectedTermChanges(deps.db, listId)).map((c) =>
      changeView(principal, c),
    ),
  };
}

export async function createProtectedTermList(
  deps: Deps,
  principal: Principal | null,
  input: { name: string; reason: string },
): Promise<
  | { status: "ok"; list: ProtectedTermListView }
  | { status: "conflict" | "not_enabled" }
> {
  const actor = requireWriter(principal);
  const hasher = deps.protectedTermHasher;
  if (!hasher) return { status: "not_enabled" };
  const out = await dbCreateList(deps.db, {
    name: input.name,
    keyId: hasher.keyId,
    actor,
    reason: input.reason,
  });
  if (out.status !== "ok") return out;
  deps.logger.info(
    { listId: out.list.id, actor, marker: "protected_terms.list_created" },
    "protected-term list created",
  );
  return { status: "ok", list: view(deps, principal, out.list) };
}

export interface ImportProtectedTermsInput {
  /** The CSV export (header row first). Plaintext: never stored or logged. */
  csv: string;
  /** Header names of the columns holding the terms. */
  columns: readonly string[];
  /** `append` adds to the list; `replace` supersedes its terms (and re-keys it). */
  mode: "append" | "replace";
  reason: string;
}

export type ImportProtectedTermsOutcome =
  /** Requested columns the CSV header lacks (as requested; never terms). */
  | { status: "missing_columns"; columns: string[] }
  | {
      status: "ok";
      list: ProtectedTermListView;
      /** Names read from the mapped columns. */
      entries: number;
      /** Names that produced no variant. */
      dropped: number;
      /** Variants newly stored (an already-listed variant is not stored twice). */
      added: number;
    }
  | {
      status:
        | "not_enabled"
        | "no_terms"
        | "too_large"
        | "not_found"
        | "retired"
        | "key_mismatch";
    };

export async function importProtectedTerms(
  deps: Deps,
  principal: Principal | null,
  listId: string,
  input: ImportProtectedTermsInput,
): Promise<ImportProtectedTermsOutcome> {
  const actor = requireWriter(principal);
  const hasher = deps.protectedTermHasher;
  if (!hasher) return { status: "not_enabled" };
  const hashed = hasher.hashCsv(input.csv, input.columns);
  // Checked before anything is stored: a misspelled or renamed column would
  // otherwise import a partial list, and a replace would drop its terms.
  if (hashed.missingColumns.length > 0) {
    return { status: "missing_columns", columns: hashed.missingColumns };
  }
  // A renamed or unmapped column reads nothing: refuse rather than store (or,
  // with replace, empty) a list that screens no term.
  if (hashed.variants.length === 0) return { status: "no_terms" };
  if (hashed.variants.length > MAX_IMPORT_VARIANTS) {
    return { status: "too_large" };
  }
  let out: Awaited<ReturnType<typeof importProtectedTermVariants>>;
  try {
    out = await importProtectedTermVariants(deps.db, {
      listId,
      keyId: hasher.keyId,
      mode: input.mode,
      entries: hashed.entries,
      dropped: hashed.dropped,
      variants: hashed.variants,
      actor,
      reason: input.reason,
    });
  } catch (err) {
    // A driver error can carry the statement's parameters (the hashes, the
    // actor and the reason). Log the class name only and rethrow a fixed
    // error with no cause, so nothing of the batch reaches a log or Sentry.
    deps.logger.error(
      {
        listId,
        errorName: err instanceof Error ? err.name : typeof err,
        marker: "protected_terms.store_failed",
      },
      "protected terms could not be stored",
    );
    throw new Error("protected terms could not be stored");
  }
  if (out.status !== "ok") return out;
  deps.logger.info(
    {
      listId,
      actor,
      mode: input.mode,
      entries: hashed.entries,
      dropped: hashed.dropped,
      variants: hashed.variants.length,
      added: out.added,
      marker: "protected_terms.imported",
    },
    "protected terms imported",
  );
  return {
    status: "ok",
    list: view(deps, principal, out.list),
    entries: hashed.entries,
    dropped: hashed.dropped,
    added: out.added,
  };
}

/**
 * Retire a list: it stops screening at the next screen in every process.
 * Needs no key, so lists can still be retired after the provider is switched.
 */
export async function retireProtectedTermList(
  deps: Deps,
  principal: Principal | null,
  listId: string,
  input: { reason: string },
): Promise<
  | { status: "ok"; list: ProtectedTermListView }
  | { status: "not_found" | "retired" }
> {
  const actor = requireWriter(principal);
  const out = await dbRetireList(deps.db, {
    listId,
    actor,
    reason: input.reason,
  });
  if (out.status !== "ok") return out;
  deps.logger.info(
    { listId, actor, marker: "protected_terms.list_retired" },
    "protected-term list retired",
  );
  return { status: "ok", list: view(deps, principal, out.list) };
}
