import type { Logger } from "pino";
import type {
  Config,
  ContentScreen,
  ContentScreenHit,
  ProtectedTermHasher,
} from "@rag/core";
import type { ProtectedTermSnapshot } from "@rag/db";
import {
  columnValues,
  createTextScreen,
  dictionaryFromHashedVariants,
  entriesFromNames,
  hashEntryVariants,
  keyIdOf,
  missingColumns,
  parseDictionaryKey,
  type TextScreen,
} from "@rag/term-screen";

/**
 * SCREEN_PROVIDER=protected-terms: the term-screen engine over keyed-hash
 * lists stored in the database (`@rag/db` protected-terms.ts) and managed
 * through the admin API.
 *
 * Freshness: every `screen` / `screenMany` call first reads the catalogue
 * version (one indexed single-row read). When it differs from the compiled
 * dictionary's, in either direction, the lists are reloaded (one shared reload for concurrent
 * callers) and recompiled before that call screens anything. Writers bump the
 * version in the writing transaction, so a write is in effect for every
 * screen that starts after it commits, in every process.
 *
 * Fails CLOSED: a version read that fails, a reload that fails, a reload that
 * returns an older catalogue than the version just read, a list hashed with a
 * different key, or malformed variants all turn every text of that call into
 * a `screen-failed` hit. The screen never falls back to the dictionary it
 * held before the change, nor to an empty one. Under COMPLIANCE_MODE=
 * strict an empty catalogue is `screen-failed` too (startup already
 * refuses it there). Logs carry markers, counts and error class names only.
 */

/** Where the database lists come from (the runtime passes `@rag/db` queries). */
export interface ProtectedTermStore {
  /** The current catalogue version (a bigint as a decimal string). */
  version(): Promise<string>;
  /** A consistent snapshot of every active list, with its version. */
  load(): Promise<ProtectedTermSnapshot>;
}

export interface ProtectedTermsScreenOptions {
  store: ProtectedTermStore;
  /** The parsed SCREEN_LIST_KEY. */
  key: Buffer;
  logger: Logger;
  complianceMode?: Config["complianceMode"];
}

const FAILED: ContentScreenHit = {
  category: "screen-failed",
  locator: "provider:protected-terms",
};

interface Compiled {
  version: bigint;
  /** Null when the catalogue holds no live variant: identifiers only. */
  text: TextScreen | null;
  entries: number;
  variants: number;
  lists: number;
}

const IDENTIFIERS_ONLY = createTextScreen({});

/** Compile a snapshot. Throws (never echoing variants) on any refusal. */
function compile(snapshot: ProtectedTermSnapshot, key: Buffer): Compiled {
  const keyId = keyIdOf(key);
  if (snapshot.lists.some((l) => l.keyId !== keyId)) {
    throw new Error(
      "protected-term list key does not match SCREEN_LIST_KEY: a list was hashed with another key " +
        "(re-import it with mode=replace under the configured key, or retire it)",
    );
  }
  const variants = snapshot.lists.flatMap((l) => l.variants);
  const entries = snapshot.lists.reduce((n, l) => n + l.entries, 0);
  const dropped = snapshot.lists.reduce((n, l) => n + l.dropped, 0);
  const base = {
    version: BigInt(snapshot.version),
    entries,
    variants: variants.length,
    lists: snapshot.lists.length,
  };
  if (variants.length === 0) return { ...base, text: null };
  const dictionary = dictionaryFromHashedVariants(
    { keyId, entries: Math.max(entries, 1), dropped, variants },
    key,
  );
  return { ...base, text: createTextScreen({ dictionary }) };
}

const errorName = (err: unknown) =>
  err instanceof Error ? err.name : typeof err;

export async function createProtectedTermsScreen(
  opts: ProtectedTermsScreenOptions,
): Promise<ContentScreen> {
  const { store, key, logger } = opts;
  const strictMode = opts.complianceMode === "strict";

  let snapshot: ProtectedTermSnapshot;
  try {
    snapshot = await store.load();
  } catch (err) {
    throw new Error(
      `SCREEN_PROVIDER=protected-terms could not load the protected-term lists (${errorName(err)})`,
    );
  }
  let state = compile(snapshot, key);
  if (state.text === null) {
    if (strictMode) {
      throw new Error(
        "COMPLIANCE_MODE=strict requires protected-term screening; " +
          "SCREEN_PROVIDER=protected-terms has no active protected-term entries " +
          "(import a list through the admin API first; see docs)",
      );
    }
  }
  logLoaded(logger, state, "content_screen.loaded");

  // One reload in flight at a time, shared by concurrent callers.
  let reloading: Promise<Compiled> | null = null;
  const reload = (): Promise<Compiled> => {
    reloading ??= (async () => {
      try {
        return compile(await store.load(), key);
      } finally {
        reloading = null;
      }
    })();
    return reloading;
  };

  /**
   * The compiled catalogue this call screens with: the held one when its
   * version is exactly `seen`, else a reload whose version is at least
   * `seen`. Any difference reloads, including a version that went DOWN (an
   * in-place database restore), so a cached dictionary is never kept just
   * because it looks newer. Throws when no reload reaches `seen`.
   */
  const snapshotFor = async (seen: bigint): Promise<Compiled> => {
    if (state.version === seen) return state;
    // A shared reload may have started before `seen` was read; if what it
    // returns is older, read once more before giving up.
    for (let attempt = 0; attempt < 2; attempt++) {
      const next = await reload();
      if (next.version >= seen) {
        if (next.version !== state.version) {
          state = next;
          logLoaded(logger, next, "content_screen.protected_terms_reloaded");
        }
        return next;
      }
    }
    throw new Error("protected-term catalogue read is older than its version");
  };

  /** The compiled screen for this call, or null when the call must fail closed. */
  const current = async (): Promise<TextScreen | null> => {
    let seen: bigint;
    try {
      seen = BigInt(await store.version());
    } catch (err) {
      logger.error(
        {
          errorName: errorName(err),
          marker: "content_screen.protected_terms_version_failed",
        },
        "protected-term catalogue version could not be read; failing closed",
      );
      return null;
    }
    let compiled: Compiled;
    try {
      compiled = await snapshotFor(seen);
    } catch (err) {
      logger.error(
        {
          errorName: errorName(err),
          marker: "content_screen.protected_terms_load_failed",
        },
        "protected-term lists changed and could not be reloaded; failing closed",
      );
      return null;
    }
    if (compiled.text) return compiled.text;
    return strictMode ? null : IDENTIFIERS_ONLY;
  };

  return {
    get namesEnabled() {
      return state.text !== null;
    },
    screen: async (text) => {
      const s = await current();
      return s ? s.screen(text) : [FAILED];
    },
    screenMany: async (texts) => {
      const s = await current();
      return texts.map((t) => (s ? s.screen(t) : [FAILED]));
    },
  };
}

function logLoaded(logger: Logger, state: Compiled, marker: string): void {
  const fields = {
    provider: "protected-terms",
    catalogueVersion: state.version.toString(),
    lists: state.lists,
    entries: state.entries,
    variants: state.variants,
    namesEnabled: state.text !== null,
  };
  if (state.text === null) {
    logger.warn(
      { ...fields, marker: "content_screen.protected_terms_empty" },
      "SCREEN_PROVIDER=protected-terms has no active protected-term entries: " +
        "protected-term screening is OFF until a list is imported",
    );
    return;
  }
  logger.info({ ...fields, marker }, "protected-term lists loaded");
}

/**
 * The hasher the admin API stores imported lists with: the configured key,
 * the name-list CSV reader and the same variant hashing the screen matches.
 */
export function createProtectedTermHasher(rawKey: string): ProtectedTermHasher {
  const key = parseDictionaryKey(rawKey);
  return {
    keyId: keyIdOf(key),
    hashCsv(csv, columns) {
      // A missing column would silently import fewer terms (and, with
      // replace, drop the ones it held): hash nothing and name it instead.
      const missing = missingColumns(csv, columns);
      if (missing.length > 0) {
        return {
          entries: 0,
          dropped: 0,
          variants: [],
          missingColumns: missing,
        };
      }
      const entries = entriesFromNames(columnValues(csv, columns));
      const { variants, dropped } = hashEntryVariants(entries, key);
      return {
        entries: entries.length,
        dropped,
        variants,
        missingColumns: [],
      };
    },
  };
}
