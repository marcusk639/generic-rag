import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  assembleDictionary,
  entryVariants,
  type TermDictionary,
  type TermEntry,
} from "./dictionary.js";

/**
 * A term list that holds no plaintext names.
 *
 * Every normalized name token is replaced by a keyed hash (HMAC-SHA-256,
 * truncated to 128 bits). Screening hashes each text token with the same key
 * and walks the same trie, so matching behaves exactly like the plain
 * dictionary. The file alone reveals nothing practical; the key is held
 * separately (a deployment secret). Both are still treated as sensitive: the
 * file is gitignored by its `.term-list.json` (or legacy
 * `.client-dictionary.json`) suffix.
 */
export const HASHED_DICTIONARY_FORMAT = "term-screen/hashed-list@1";

/**
 * Format ids written by earlier builders of this engine (`@rag/class-screen`).
 * The file layout and hashing are identical, so these files load unchanged.
 */
export const LEGACY_HASHED_DICTIONARY_FORMATS: readonly string[] = [
  "class-screen/hashed-dictionary@1",
];

const ACCEPTED_FORMATS: ReadonlySet<string> = new Set([
  HASHED_DICTIONARY_FORMAT,
  ...LEGACY_HASHED_DICTIONARY_FORMATS,
]);

/**
 * A synthetic entry every hashed file carries, so the release self-test can
 * prove name screening works without knowing any real name.
 */
export const CANARY_ENTRY: TermEntry = {
  first: "Zephyrine",
  last: "Canarywood",
};
const CANARY_PHRASE = "zephyrine canarywood";
/** Variants the canary entry contributes ("first last", "last first"). */
const CANARY_VARIANTS = entryVariants([CANARY_ENTRY]).variants.length;

const MIN_KEY_BYTES = 32;

export interface HashedDictionaryFile {
  format: typeof HASHED_DICTIONARY_FORMAT;
  /** Identifies the key without revealing it, so a wrong key fails at load. */
  keyId: string;
  /** Entries read, excluding the canary. */
  entries: number;
  /** Entries that produced no variant. */
  dropped: number;
  /** Token sequences; each token is a keyed hash. */
  variants: string[][];
}

/** Below this many distinct byte values a 32+ byte key is not random (e.g. "abab…"). */
const MIN_DISTINCT_BYTES = 16;

const HEX = /^(?:[0-9a-f]{2})+$/i;
/** Standard base64 with correct padding (what `openssl rand -base64` prints). */
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeKey(v: string): Buffer | null {
  if (v.startsWith("hex:")) {
    const h = v.slice(4);
    return HEX.test(h) ? Buffer.from(h, "hex") : null;
  }
  if (v.startsWith("base64:")) return strictBase64(v.slice(7));
  if (HEX.test(v)) return Buffer.from(v, "hex");
  return strictBase64(v);
}

/** Decode only canonical base64: the bytes must re-encode to exactly `v`. */
function strictBase64(v: string): Buffer | null {
  if (v === "") return Buffer.alloc(0);
  if (!BASE64.test(v)) return null;
  const b = Buffer.from(v, "base64");
  return b.toString("base64") === v ? b : null;
}

/**
 * Parse the dictionary key: `hex:<hex>`, `base64:<base64>`, or unprefixed
 * (hex if it is all hex digit pairs, else base64). Only strict hex or
 * canonical, padded base64 is accepted: Node's lenient base64 decoder would
 * otherwise turn a passphrase into "random-looking" bytes. It must be at
 * least 32 bytes and look random. Generate one with `openssl rand -hex 32`
 * or `openssl rand -base64 32`.
 *
 * Why randomness matters: every file carries the public canary's hashes, so
 * anyone holding the file can test a guessed key offline. Only a random key
 * makes that guess infeasible.
 */
export function parseDictionaryKey(raw: string | undefined): Buffer {
  const key = decodeKey((raw ?? "").trim());
  if (key === null) {
    throw new Error(
      "term list key must be hex or base64 (generate one with `openssl rand -hex 32` or `openssl rand -base64 32`)",
    );
  }
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(
      `term list key must be at least ${MIN_KEY_BYTES} bytes (hex or base64)`,
    );
  }
  if (new Set(key).size < MIN_DISTINCT_BYTES) {
    throw new Error(
      "term list key is not random enough; generate one with `openssl rand -hex 32`",
    );
  }
  return key;
}

/**
 * Identifies the key in the file without being a cheaper oracle than the
 * hashes themselves. The derivation label keeps its original
 * `class-screen-key-id` value: changing it would make every existing file
 * fail its key check.
 */
export function keyIdOf(key: Buffer): string {
  return createHmac("sha256", key)
    .update("class-screen-key-id")
    .digest("hex")
    .slice(0, 16);
}

/** The keyed token hash. Internal: shared with hashed-variants.ts, not exported from the index. */
export function hasher(key: Buffer): (token: string) => string {
  return (token) =>
    createHmac("sha256", key).update(token).digest("hex").slice(0, 32);
}

/** Build the hashed file contents. Adds the canary entry. */
export function buildHashedDictionaryFile(
  entries: readonly TermEntry[],
  key: Buffer,
): HashedDictionaryFile {
  const { variants, dropped } = entryVariants([...entries, CANARY_ENTRY]);
  // A file holding only the canary passes every startup check while
  // screening no real name (e.g. an export whose name column was renamed).
  if (variants.length <= CANARY_VARIANTS) {
    throw new Error(
      "no entries produced a term variant; refusing to build a dictionary that screens no real name",
    );
  }
  const h = hasher(key);
  return {
    format: HASHED_DICTIONARY_FORMAT,
    keyId: keyIdOf(key),
    entries: entries.length,
    dropped,
    variants: variants.map((v) => v.map(h)),
  };
}

/** Build a dictionary from parsed hashed-file contents. Errors never echo contents. */
export function hashedDictionaryFrom(
  file: unknown,
  key: Buffer,
): TermDictionary {
  const f = file as Partial<HashedDictionaryFile> | null;
  if (!f || typeof f.format !== "string" || !ACCEPTED_FORMATS.has(f.format)) {
    throw new Error(`term list is not a ${HASHED_DICTIONARY_FORMAT} file`);
  }
  if (f.keyId !== keyIdOf(key)) {
    throw new Error("term list key does not match the file");
  }
  const ok =
    Array.isArray(f.variants) &&
    f.variants.every(
      (v) =>
        Array.isArray(v) &&
        v.length > 0 &&
        v.every((t) => typeof t === "string"),
    );
  if (!ok) throw new Error("term list file has malformed variants");
  if (
    typeof f.entries !== "number" ||
    f.entries < 1 ||
    (f.variants as string[][]).length <= CANARY_VARIANTS
  ) {
    throw new Error("term list file contains no protected terms");
  }
  return assembleDictionary(
    f.variants as string[][],
    typeof f.dropped === "number" ? f.dropped : 0,
    hasher(key),
    CANARY_PHRASE,
  );
}

export function loadHashedTermDictionary(
  filePath: string,
  key: Buffer,
): TermDictionary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new Error("term list file is unreadable or not JSON");
  }
  return hashedDictionaryFrom(parsed, key);
}
