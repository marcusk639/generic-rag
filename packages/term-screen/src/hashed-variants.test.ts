import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canaryName } from "./dictionary.js";
import {
  buildHashedDictionaryFile,
  hashedDictionaryFrom,
  keyIdOf,
  parseDictionaryKey,
} from "./hashed-dictionary.js";
import {
  dictionaryFromHashedVariants,
  hashEntryVariants,
  HASHED_TOKEN_PATTERN,
  MAX_VARIANT_TOKENS,
} from "./hashed-variants.js";

const testKey = (seed: string): string =>
  createHash("sha256").update(seed).digest("hex");
const KEY = parseDictionaryKey(testKey("variants-key-1"));
const OTHER = parseDictionaryKey(testKey("variants-key-2"));
const ENTRIES = [
  { first: "Avery", last: "Quillfeather", spouseFirst: "Jordan" },
  { entity: "Brightwater Tile & Stone LLC" },
];

describe("hashEntryVariants", () => {
  it("hashes every token, holds no plaintext, and adds no canary", () => {
    const out = hashEntryVariants(ENTRIES, KEY);
    const flat = JSON.stringify(out);
    for (const word of ["avery", "quillfeather", "brightwater", "jordan"]) {
      expect(flat.toLowerCase()).not.toContain(word);
    }
    expect(out.variants.length).toBeGreaterThan(0);
    for (const v of out.variants) {
      for (const t of v) expect(t).toMatch(HASHED_TOKEN_PATTERN);
    }
    // The file builder adds the canary; the bare hash does not.
    const file = buildHashedDictionaryFile(ENTRIES, KEY);
    expect(file.variants.length).toBeGreaterThan(out.variants.length);
    expect(out.dropped).toBe(0);
  });

  it("produces exactly the variants the file builder stores for the same key", () => {
    const out = hashEntryVariants(ENTRIES, KEY);
    const file = buildHashedDictionaryFile(ENTRIES, KEY);
    const stored = new Set(file.variants.map((v) => v.join(" ")));
    for (const v of out.variants) expect(stored.has(v.join(" "))).toBe(true);
  });

  it("drops (and counts) a name longer than MAX_VARIANT_TOKENS tokens, keeping the rest", () => {
    const long = {
      entity: Array.from({ length: 70 }, (_, i) => `Word${i}x`).join(" "),
    };
    const out = hashEntryVariants([long, ...ENTRIES], KEY);
    expect(out.dropped).toBe(1);
    expect(out.variants.length).toBe(
      hashEntryVariants(ENTRIES, KEY).variants.length,
    );
    for (const v of out.variants) {
      expect(v.length).toBeLessThanOrEqual(MAX_VARIANT_TOKENS);
    }
  });

  it("counts entries that produce no variant as dropped", () => {
    const out = hashEntryVariants([{ entity: "x" }, ...ENTRIES], KEY);
    expect(out.dropped).toBe(1);
  });
});

describe("dictionaryFromHashedVariants", () => {
  const base = () => {
    const { variants, dropped } = hashEntryVariants(ENTRIES, KEY);
    return { keyId: keyIdOf(KEY), entries: ENTRIES.length, dropped, variants };
  };

  it("matches what the file-based dictionary matches, and catches the canary", () => {
    const dict = dictionaryFromHashedVariants(base(), KEY);
    const fileDict = hashedDictionaryFrom(
      buildHashedDictionaryFile(ENTRIES, KEY),
      KEY,
    );
    for (const text of [
      "Spoke with Avery Quillfeather",
      "Quillfeather, Avery & Jordan",
      "Brightwater Tile and Stone LLC",
      "nothing protected here",
    ]) {
      expect(dict.find(text), text).toEqual(fileDict.find(text));
    }
    expect(dict.find(canaryName(dict))).toHaveLength(1);
    expect(dict.find("Zephyrine Canarywood")).toHaveLength(1);
  });

  it("refuses a key whose id does not match, without echoing contents", () => {
    expect(() => dictionaryFromHashedVariants(base(), OTHER)).toThrow(
      /key does not match/,
    );
    try {
      dictionaryFromHashedVariants(base(), OTHER);
    } catch (err) {
      expect(String(err)).not.toMatch(/[0-9a-f]{32}/);
    }
  });

  it("refuses an empty catalogue: no variants means no protected terms", () => {
    expect(() =>
      dictionaryFromHashedVariants(
        { keyId: keyIdOf(KEY), entries: 0, dropped: 0, variants: [] },
        KEY,
      ),
    ).toThrow(/no protected terms/);
  });

  it("refuses a token that is not a keyed hash (e.g. a plaintext word)", () => {
    const b = base();
    const bad = { ...b, variants: [...b.variants, ["avery"]] };
    expect(() => dictionaryFromHashedVariants(bad, KEY)).toThrow(
      /malformed variants/,
    );
    try {
      dictionaryFromHashedVariants(bad, KEY);
    } catch (err) {
      expect(String(err)).not.toContain("avery");
    }
  });

  it("refuses an empty variant", () => {
    const b = base();
    expect(() =>
      dictionaryFromHashedVariants(
        { ...b, variants: [...b.variants, []] },
        KEY,
      ),
    ).toThrow(/malformed variants/);
  });
});
