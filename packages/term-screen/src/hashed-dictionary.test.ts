import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canaryName } from "./dictionary.js";
import {
  buildHashedDictionaryFile,
  HASHED_DICTIONARY_FORMAT,
  hashedDictionaryFrom,
  LEGACY_HASHED_DICTIONARY_FORMATS,
  loadHashedTermDictionary,
  parseDictionaryKey,
} from "./hashed-dictionary.js";
import { runSelfTest } from "./self-test.js";

/** Deterministic but random-looking test keys. */
const testKey = (seed: string): string =>
  createHash("sha256").update(seed).digest("hex");
const KEY = parseDictionaryKey(testKey("key-1"));
const OTHER = parseDictionaryKey(testKey("key-2"));
const ENTRIES = [
  { first: "Avery", last: "Quillfeather", spouseFirst: "Jordan" },
  { entity: "Brightwater Tile & Stone LLC" },
];

describe("hashed term list", () => {
  const file = buildHashedDictionaryFile(ENTRIES, KEY);
  const dict = hashedDictionaryFrom(file, KEY);

  it("matches the same forms as the plain dictionary", () => {
    for (const text of [
      "Spoke with Avery Quillfeather",
      "Quillfeather, Avery & Jordan",
      "Avery J. Quillfeather's return",
      "Brightwater Tile and Stone LLC",
      "2025_avery_quillfeather.pdf",
    ]) {
      expect(dict.find(text), text).toHaveLength(1);
    }
    expect(dict.find("the Quillfeather file")).toEqual([]);
  });

  it("holds no plaintext name token in the file", () => {
    const serialized = JSON.stringify(file).toLowerCase();
    for (const token of [
      "avery",
      "quillfeather",
      "jordan",
      "brightwater",
      "zephyrine",
    ]) {
      expect(serialized).not.toContain(token);
    }
  });

  it("refuses the wrong key without echoing contents", () => {
    expect(() => hashedDictionaryFrom(file, OTHER)).toThrow(
      /key does not match/,
    );
  });

  it("refuses a file of the wrong format or with malformed variants", () => {
    expect(() => hashedDictionaryFrom({ ...file, format: "x" }, KEY)).toThrow(
      /not a/,
    );
    expect(() =>
      hashedDictionaryFrom({ ...file, variants: [[1]] }, KEY),
    ).toThrow(/malformed/);
  });

  it("carries a synthetic canary so the self-test needs no real name", async () => {
    expect(canaryName(dict)).toBe("zephyrine canarywood");
    expect(dict.find("Prepared for Zephyrine Canarywood")).toHaveLength(1);
    const report = await runSelfTest({
      dictionary: dict,
      ocr: {
        recognize: async () => {
          throw new Error("no image");
        },
      },
    });
    expect(report.failures).toEqual([]);
  });

  it("rejects a short key, a non-random key, and a missing key", () => {
    expect(() => parseDictionaryKey(testKey("x").slice(0, 32))).toThrow(
      /32 bytes/,
    );
    expect(() => parseDictionaryKey("ab".repeat(32))).toThrow(/not random/);
    expect(() => parseDictionaryKey(undefined)).toThrow(/32 bytes/);
  });

  it("refuses a passphrase or anything that is not strict hex or base64", () => {
    for (const raw of [
      "correct horse battery staple rag system protected terms key",
      "correcthorsebatterystapleragsystemprotectedtermskey0123456789",
      // base64 with a stray character, missing padding, or wrong padding
      `${Buffer.from(testKey("p"), "hex").toString("base64")}!`,
      Buffer.from(testKey("p"), "hex").toString("base64").replace(/=+$/, ""),
      `${Buffer.from(testKey("p"), "hex").toString("base64")}==`,
      `hex:${testKey("p")}zz`,
      `hex:${testKey("p").slice(1)}`,
      `base64:${Buffer.from(testKey("p"), "hex").toString("base64url")}`,
    ]) {
      expect(() => parseDictionaryKey(raw), raw).toThrow(
        /hex or base64|32 bytes/,
      );
    }
  });

  it("accepts keys generated the documented ways (openssl rand -hex/-base64 32)", () => {
    for (let i = 0; i < 50; i++) {
      const bytes = createHash("sha256").update(`gen-${i}`).digest();
      const hex = bytes.toString("hex");
      const b64 = bytes.toString("base64");
      for (const raw of [
        hex,
        hex.toUpperCase(),
        b64,
        `hex:${hex}`,
        `base64:${b64}`,
        `${b64}\n`,
      ]) {
        expect(parseDictionaryKey(raw).equals(bytes), raw).toBe(true);
      }
    }
  });

  it("accepts hex, base64, and explicit prefixes, all to the same key", () => {
    const hex = testKey("k");
    const b64 = Buffer.from(hex, "hex").toString("base64");
    const k = parseDictionaryKey(hex);
    expect(parseDictionaryKey(`hex:${hex}`).equals(k)).toBe(true);
    expect(parseDictionaryKey(`base64:${b64}`).equals(k)).toBe(true);
    expect(parseDictionaryKey(b64).equals(k)).toBe(true);
  });

  it("round-trips through a file on disk", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cs-hash-"));
    const out = path.join(dir, "t.term-list.json");
    writeFileSync(out, JSON.stringify(file));
    expect(JSON.parse(readFileSync(out, "utf8")).format).toBe(file.format);
    expect(
      loadHashedTermDictionary(out, KEY).find("Avery Quillfeather"),
    ).toHaveLength(1);
  });

  it("refuses to build or load a dictionary holding only the canary", () => {
    expect(() => buildHashedDictionaryFile([], KEY)).toThrow(
      /screens no real name/,
    );
    expect(() =>
      buildHashedDictionaryFile([{ last: "Onlysurname" }], KEY),
    ).toThrow(/screens no real name/);
    const canaryOnly = {
      ...file,
      entries: 0,
      variants: file.variants.slice(-2),
    };
    expect(() => hashedDictionaryFrom(canaryOnly, KEY)).toThrow(
      /contains no protected terms/,
    );
    expect(() =>
      hashedDictionaryFrom({ ...file, entries: undefined }, KEY),
    ).toThrow(/contains no protected terms/);
  });
});

describe("hashed term list format ids", () => {
  const file = buildHashedDictionaryFile(ENTRIES, KEY);

  it("writes the neutral format id", () => {
    expect(HASHED_DICTIONARY_FORMAT).toBe("term-screen/hashed-list@1");
    expect(file.format).toBe("term-screen/hashed-list@1");
  });

  it("still loads a file written by the earlier class-screen builder", () => {
    // Deployments upgrading in place keep their existing file and key.
    expect(LEGACY_HASHED_DICTIONARY_FORMATS).toContain(
      "class-screen/hashed-dictionary@1",
    );
    const legacy = { ...file, format: "class-screen/hashed-dictionary@1" };
    const dict = hashedDictionaryFrom(legacy, KEY);
    expect(dict.find("Spoke with Avery Quillfeather")).toHaveLength(1);
    expect(dict.find("Prepared for Zephyrine Canarywood")).toHaveLength(1);
  });

  it("still loads a legacy file from disk and refuses it with the wrong key", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cs-legacy-"));
    const out = path.join(dir, "old.client-dictionary.json");
    writeFileSync(
      out,
      JSON.stringify({ ...file, format: "class-screen/hashed-dictionary@1" }),
    );
    expect(
      loadHashedTermDictionary(out, KEY).find("Avery Quillfeather"),
    ).toHaveLength(1);
    expect(() => loadHashedTermDictionary(out, OTHER)).toThrow(
      /key does not match/,
    );
  });

  it("applies every refusal to a legacy-format file too", () => {
    const legacy = { ...file, format: "class-screen/hashed-dictionary@1" };
    expect(() =>
      hashedDictionaryFrom({ ...legacy, variants: [[1]] }, KEY),
    ).toThrow(/malformed/);
    expect(() =>
      hashedDictionaryFrom(
        { ...legacy, entries: 0, variants: legacy.variants.slice(-2) },
        KEY,
      ),
    ).toThrow(/contains no protected terms/);
    expect(() =>
      hashedDictionaryFrom({ ...legacy, format: "class-screen/other@1" }, KEY),
    ).toThrow(/not a/);
  });
});
