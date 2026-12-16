import { readFileSync } from "node:fs";
import { fold, originalSpan } from "./normalize.js";
import type { Span } from "./types.js";

/**
 * One protected name. A person has `first` + `last` (and optionally a spouse
 * on a joint record); an organisation has `entity`.
 */
export interface TermEntry {
  first?: string;
  last?: string;
  spouseFirst?: string;
  entity?: string;
}

/**
 * A term list is sensitive data in its own right: a list of protected names
 * is itself the data being protected.
 * It is built and held locally, never placed in a prompt, never sent to a
 * model, and never committed. Names live only inside a closure; the object
 * itself exposes counts.
 */
export interface TermDictionary {
  /** Number of name variants held. */
  readonly size: number;
  /** Entries that produced no variant (missing or too-short names). Check this after a build. */
  readonly dropped: number;
  /** Spans of `text` (original offsets) that match a protected term. */
  find(text: string): Span[];
}

const MIN_TOKEN_LENGTH = 2;
const ENTITY_SUFFIX_TOKENS = new Set([
  "llc",
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "ltd",
  "limited",
  "lp",
  "llp",
  "lllp",
  "pllc",
  "pc",
  "pa",
  "the",
]);
const MIN_ENTITY_LENGTH = 3;
const AMPERSAND = "&";

interface Token {
  t: string;
  s: number;
  e: number;
}

/**
 * Split folded text into name tokens. Letters and digits form tokens;
 * apostrophes are removed without splitting ("o'rourke" → "orourke") and a
 * possessive "'s" is dropped; "&" is
 * its own token and "and" is read as "&"; everything else (space, comma,
 * period, hyphen, underscore, line break) separates tokens. The same rule
 * tokenizes dictionary names and screened text, so "Acme, Inc." matches
 * "Acme Inc" and "avery_quillfeather.pdf" matches "Avery Quillfeather".
 */
function tokenize(folded: string): Token[] {
  const tokens: Token[] = [];
  let cur = "";
  let s = -1;
  let e = -1;
  const flush = (): void => {
    if (cur) tokens.push({ t: cur === "and" ? AMPERSAND : cur, s, e });
    cur = "";
  };
  for (let i = 0; i < folded.length; i++) {
    const c = folded[i]!;
    if (/[\p{L}\p{N}]/u.test(c)) {
      if (!cur) s = i;
      cur += c;
      e = i + 1;
    } else if (c === "'" && cur) {
      // Possessive "'s" ends the name ("Quillfeather's" → "quillfeather"); any other apostrophe is dropped ("o'rourke" → "orourke").
      const after = folded[i + 2];
      if (
        folded[i + 1] === "s" &&
        (after === undefined || !/[\p{L}\p{N}]/u.test(after))
      ) {
        flush();
        i++;
      }
    } else {
      flush();
      if (c === AMPERSAND) tokens.push({ t: AMPERSAND, s: i, e: i + 1 });
    }
  }
  flush();
  return tokens;
}

const nameTokens = (s: string | undefined): string[] =>
  tokenize(fold(s ?? "").text).map((t) => t.t);

const longEnough = (tokens: string[]): boolean =>
  tokens.length > 0 && tokens.every((t) => t.length >= MIN_TOKEN_LENGTH);

/** Every ordering a name list and common document conventions use. */
function variants(e: TermEntry): string[][] {
  const out: string[][] = [];
  const entity = nameTokens(e.entity);
  if (entity.join("").length >= MIN_ENTITY_LENGTH) {
    out.push(entity);
    // Prose usually drops the legal suffix and a leading "the". Keep the
    // stripped form only if two or more words remain, so a single generic
    // word ("Summit") never becomes a pattern on its own.
    let core = entity;
    while (core.length > 0 && ENTITY_SUFFIX_TOKENS.has(core[core.length - 1]!))
      core = core.slice(0, -1);
    while (core.length > 0 && core[0] === "the") core = core.slice(1);
    if (core.length >= 2 && core.length < entity.length) out.push(core);
  }

  const first = nameTokens(e.first);
  const last = nameTokens(e.last);
  const spouse = nameTokens(e.spouseFirst);
  if (longEnough(first) && longEnough(last)) {
    out.push([...first, ...last], [...last, ...first]);
    if (longEnough(spouse)) {
      out.push(
        [...last, ...first, AMPERSAND, ...spouse],
        [...first, AMPERSAND, ...spouse, ...last],
        [...spouse, ...last],
        [...last, ...spouse],
      );
    }
  }
  return out;
}

interface TrieNode {
  children: Map<string, TrieNode>;
  terminal: boolean;
}

const node = (): TrieNode => ({ children: new Map(), terminal: false });

/** Module-private: lets the self-test draw one stored name without exposing it on the object. */
const canaries = new WeakMap<TermDictionary, string>();

/** Maps a normalized token to the key stored in the trie: itself, or a keyed hash. */
export type TokenKey = (token: string) => string;

const plainKey: TokenKey = (t) => t;

/**
 * Build a dictionary from token sequences whose tokens are already trie keys.
 * Internal: shared by the plain and hashed builders, not exported from the
 * package index. `canary` is a plaintext phrase the dictionary must match.
 */
export function assembleDictionary(
  keyedVariants: Iterable<readonly string[]>,
  dropped: number,
  key: TokenKey,
  canary: string,
): TermDictionary {
  const root = node();
  let size = 0;
  for (const v of keyedVariants) {
    let n = root;
    for (const t of v) {
      let next = n.children.get(t);
      if (!next) {
        next = node();
        n.children.set(t, next);
      }
      n = next;
    }
    if (!n.terminal) {
      n.terminal = true;
      size++;
    }
  }
  if (size === 0) {
    throw new Error(
      "term list is empty after filtering; refusing to screen without one",
    );
  }

  /** Longest dictionary match starting at token i; one single-letter token (a middle initial) may be skipped per gap. */
  function longestFrom(tokens: Token[], keys: string[], i: number): number {
    let n = root;
    let best = -1;
    let skipped = false;
    for (let j = i; j < tokens.length; j++) {
      const t = tokens[j]!.t;
      const next = n.children.get(keys[j]!);
      if (next) {
        n = next;
        skipped = false;
        if (n.terminal) best = j;
        continue;
      }
      if (!skipped && n !== root && t.length === 1 && t !== AMPERSAND) {
        skipped = true;
        continue;
      }
      break;
    }
    return best;
  }

  const dictionary: TermDictionary = {
    size,
    dropped,
    find(text) {
      const folded = fold(text);
      const tokens = tokenize(folded.text);
      const keys = tokens.map((t) => key(t.t));
      const spans: Span[] = [];
      let i = 0;
      while (i < tokens.length) {
        const end = longestFrom(tokens, keys, i);
        if (end < 0) {
          i++;
          continue;
        }
        spans.push(originalSpan(folded, tokens[i]!.s, tokens[end]!.e));
        i = end + 1;
      }
      return spans;
    },
  };
  Object.freeze(dictionary);
  canaries.set(dictionary, canary);
  return dictionary;
}

/** Name variants of each entry, as normalized tokens. Internal. */
export function entryVariants(entries: readonly TermEntry[]): {
  variants: string[][];
  dropped: number;
} {
  const out: string[][] = [];
  let dropped = 0;
  for (const entry of entries) {
    const vs = variants(entry);
    if (vs.length === 0) dropped++;
    out.push(...vs);
  }
  return { variants: out, dropped };
}

export function buildTermDictionary(
  entries: readonly TermEntry[],
): TermDictionary {
  const { variants: vs, dropped } = entryVariants(entries);
  const canary = vs[0]?.join(" ") ?? "";
  return assembleDictionary(vs, dropped, plainKey, canary);
}

/** For the release self-test only. Not exported from the package index. */
export function canaryName(dictionary: TermDictionary): string {
  const name = canaries.get(dictionary);
  if (name === undefined) throw new Error("not a built dictionary");
  return name;
}

/**
 * Load a dictionary from a local JSON file holding an array of
 * `TermEntry`. Errors never echo file contents.
 */
export function loadTermDictionary(filePath: string): TermDictionary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new Error("term list file is unreadable or not JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("term list file must hold a JSON array");
  }
  const entries: TermEntry[] = parsed.map((raw, i) => {
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`term list entry ${i} is not an object`);
    }
    const r = raw as Record<string, unknown>;
    const pick = (k: string): string | undefined =>
      typeof r[k] === "string" ? (r[k] as string) : undefined;
    return {
      first: pick("first"),
      last: pick("last"),
      spouseFirst: pick("spouseFirst"),
      entity: pick("entity"),
    };
  });
  return buildTermDictionary(entries);
}
