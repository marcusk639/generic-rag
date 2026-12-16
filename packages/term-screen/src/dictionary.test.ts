import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { buildTermDictionary, loadTermDictionary } from "./dictionary.js";

/** Synthetic names only. */
const dict = buildTermDictionary([
  { first: "Avery", last: "Quillfeather", spouseFirst: "Jordan" },
  { first: "Seán", last: "O'Rourke-Vance" },
  { entity: "Brightwater Tile & Stone LLC" },
]);

function found(text: string): string[] {
  return dict.find(text).map(({ start, end }) => text.slice(start, end));
}

describe("term list", () => {
  it("matches 'First Last'", () => {
    expect(found("Spoke with Avery Quillfeather today.")).toEqual([
      "Avery Quillfeather",
    ]);
  });

  it("matches 'Last, First'", () => {
    expect(found("File: Quillfeather, Avery")).toEqual(["Quillfeather, Avery"]);
  });

  it("matches 'Last, First & Spouse' and 'Last, First and Spouse'", () => {
    expect(found("Quillfeather, Avery & Jordan - 2025")).toEqual([
      "Quillfeather, Avery & Jordan",
    ]);
    expect(found("Quillfeather, Avery and Jordan")).toEqual([
      "Quillfeather, Avery and Jordan",
    ]);
  });

  it("matches 'First & Spouse Last'", () => {
    expect(found("Avery & Jordan Quillfeather")).toEqual([
      "Avery & Jordan Quillfeather",
    ]);
  });

  it("is case-insensitive and tolerant of line breaks and repeated spaces", () => {
    expect(found("AVERY\n  quillfeather")).toEqual(["AVERY\n  quillfeather"]);
  });

  it("treats straight and curly apostrophes as the same", () => {
    expect(found("Seán O’Rourke-Vance")).toEqual(["Seán O’Rourke-Vance"]);
  });

  it("matches entity names", () => {
    expect(found("Invoice for Brightwater Tile & Stone LLC")).toEqual([
      "Brightwater Tile & Stone LLC",
    ]);
  });

  it("does not match inside a longer word", () => {
    expect(found("Avery Quillfeathers")).toEqual([]);
  });

  it("does not match a surname alone", () => {
    expect(found("the Quillfeather file")).toEqual([]);
  });

  it("exposes only counts: names never appear in JSON or inspect output", () => {
    expect(JSON.parse(JSON.stringify(dict))).toEqual({
      size: dict.size,
      dropped: 0,
    });
    expect(inspect(dict)).not.toContain("quillfeather");
    expect(Object.keys(dict)).toEqual(["size", "dropped", "find"]);
  });

  it("matches with no space after the comma", () => {
    expect(found("Quillfeather,Avery")).toEqual(["Quillfeather,Avery"]);
  });

  it("matches 'and' in the text when the entry has '&', and the reverse", () => {
    expect(found("Brightwater Tile and Stone LLC")).toHaveLength(1);
    const d = buildTermDictionary([{ entity: "Quillfeather and Sons" }]);
    expect(d.find("Quillfeather & Sons")).toHaveLength(1);
  });

  it("matches across accents, decomposed accents and soft hyphens", () => {
    expect(found("Sean O'Rourke-Vance")).toHaveLength(1);
    expect(found("Se\u0061\u0301n O'Rourke-Vance")).toHaveLength(1);
    expect(found("Avery Quill\u00ADfeather")).toHaveLength(1);
  });

  it("matches with a middle initial", () => {
    expect(found("Avery J. Quillfeather")).toEqual(["Avery J. Quillfeather"]);
  });

  it("matches entity punctuation variants and filename forms", () => {
    const d = buildTermDictionary([{ entity: "Acme Widgets, Inc." }]);
    expect(d.find("acme widgets inc")).toHaveLength(1);
    expect(found("2025_avery_quillfeather_return.pdf")).toHaveLength(1);
    expect(found("Avery-Quillfeather")).toHaveLength(1);
  });

  it("matches possessives", () => {
    expect(found("Avery Quillfeather's 1040")).toHaveLength(1);
    expect(found("Seán O’Rourke-Vance’s return")).toHaveLength(1);
    expect(found("O'Rourke-Vance, Seán")).toHaveLength(1);
  });

  it("matches a business without its legal suffix, but never a single leftover word", () => {
    const d = buildTermDictionary([
      { entity: "Brightwater Tile & Stone, LLC" },
      { entity: "Canarywood Inc" },
    ]);
    expect(
      d.find("work for Brightwater Tile and Stone this week"),
    ).toHaveLength(1);
    expect(d.find("Brightwater Tile & Stone LLC")).toHaveLength(1);
    expect(d.find("the canarywood file")).toEqual([]);
    expect(d.find("Canarywood Inc.")).toHaveLength(1);
  });

  it("reports entries it had to drop", () => {
    const d = buildTermDictionary([
      { first: "Avery", last: "Quillfeather" },
      { last: "Onlysurname" },
      { first: "J", last: "Q" },
    ]);
    expect(d.dropped).toBe(2);
  });

  it("scans 100 KB against 20,000 contacts in well under a second", () => {
    const entries = Array.from({ length: 20_000 }, (_, i) => ({
      first: `Given${i}`,
      last: `Family${i}`,
      spouseFirst: `Partner${i}`,
    }));
    const big = buildTermDictionary(entries);
    const text = "Open the template and post the entry to the ledger. ".repeat(
      2_000,
    );
    const t0 = performance.now();
    expect(big.find(text)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(big.find(`${text} Given19999 Family19999`)).toHaveLength(1);
  });

  it("drops entries too short to be safe and rejects a dictionary left empty", () => {
    expect(() => buildTermDictionary([{ first: "A", last: "" }])).toThrow(
      /empty/i,
    );
  });

  it("loads a JSON file of entries from a local path", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cs-dict-"));
    const file = path.join(dir, "names.term-list.json");
    writeFileSync(
      file,
      JSON.stringify([{ first: "Avery", last: "Quillfeather" }]),
    );
    const loaded = loadTermDictionary(file);
    expect(loaded.find("Avery Quillfeather")).toHaveLength(1);
  });

  it("refuses a malformed dictionary file without echoing its contents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cs-dict-"));
    const file = path.join(dir, "bad.term-list.json");
    writeFileSync(file, '{"first":"Avery","last":"Quillfeather"}');
    expect(() => loadTermDictionary(file)).toThrow(/array/);
    try {
      loadTermDictionary(file);
    } catch (e) {
      expect(String(e)).not.toContain("Quillfeather");
    }
  });
});
