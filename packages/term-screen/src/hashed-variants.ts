import {
  entryVariants,
  type TermDictionary,
  type TermEntry,
} from "./dictionary.js";
import {
  HASHED_DICTIONARY_FORMAT,
  hashedDictionaryFrom,
  hasher,
  CANARY_ENTRY as CANARY,
  type HashedDictionaryFile,
} from "./hashed-dictionary.js";

/**
 * Keyed-hash variants for storage that accumulates terms over time (e.g. a
 * database of protected-term lists) instead of one list file. The tokens are
 * exactly what `buildHashedDictionaryFile` writes for the same key, so the
 * representation is `term-screen/hashed-list@1` without the file envelope.
 */

/** Longest name variant kept, in tokens (the database CHECK allows 1-64). */
export const MAX_VARIANT_TOKENS = 64;

/** A keyed token hash: HMAC-SHA-256 truncated to 128 bits, lowercase hex. */
export const HASHED_TOKEN_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Hash each entry's name variants with `key`. Unlike the file builder this
 * adds NO canary: the canary is added once, at compile time
 * (`dictionaryFromHashedVariants`), however many lists the variants came from.
 */
export function hashEntryVariants(
  entries: readonly TermEntry[],
  key: Buffer,
): { variants: string[][]; dropped: number } {
  const h = hasher(key);
  const out: string[][] = [];
  let dropped = 0;
  for (const entry of entries) {
    // A name longer than MAX_VARIANT_TOKENS tokens is not a name; storage
    // refuses such a variant, so drop it here and count it.
    const vs = entryVariants([entry]).variants.filter(
      (v) => v.length <= MAX_VARIANT_TOKENS,
    );
    if (vs.length === 0) dropped++;
    for (const v of vs) out.push(v.map(h));
  }
  return { variants: out, dropped };
}

export interface HashedVariantSet {
  /** `keyIdOf` the key every variant was hashed with. */
  keyId: string;
  /** Entries the variants came from. */
  entries: number;
  /** Entries that produced no variant. */
  dropped: number;
  variants: readonly (readonly string[])[];
}

/**
 * Compile stored hashed variants into a dictionary. Adds the canary, then
 * applies every refusal of `hashedDictionaryFrom`: a key id that does not
 * match `key`, malformed variants, and a set with no protected terms all
 * throw. A token that is not a keyed hash (e.g. a plaintext word that reached
 * storage) is malformed too. Errors never echo the variants.
 */
export function dictionaryFromHashedVariants(
  set: HashedVariantSet,
  key: Buffer,
): TermDictionary {
  const ok = set.variants.every(
    (v) =>
      Array.isArray(v) &&
      v.length > 0 &&
      v.every((t) => typeof t === "string" && HASHED_TOKEN_PATTERN.test(t)),
  );
  if (!ok) throw new Error("term list has malformed variants");
  const canary = hashEntryVariants([CANARY], key).variants;
  const file: HashedDictionaryFile = {
    format: HASHED_DICTIONARY_FORMAT,
    keyId: set.keyId,
    entries: set.entries,
    dropped: set.dropped,
    variants: [...set.variants.map((v) => [...v]), ...canary],
  };
  return hashedDictionaryFrom(file, key);
}
