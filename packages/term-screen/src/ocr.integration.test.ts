import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildTermDictionary } from "./dictionary.js";
import { createTesseractOcr } from "./ocr.js";
import { createItemScreen } from "./screen.js";
import { runSelfTest } from "./self-test.js";

function hasTesseract(): boolean {
  try {
    execFileSync("tesseract", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Synthetic: "Client: Avery Quillfeather" / "SSN 078-05-1120", rendered by ImageMagick. */
const FIXTURE = new URL(
  "../fixtures/synthetic-screenshot.png",
  import.meta.url,
);
const dictionary = buildTermDictionary([
  { first: "Avery", last: "Quillfeather" },
]);

describe.skipIf(!hasTesseract())("term-screen with real local OCR", () => {
  const ocr = createTesseractOcr();

  it("finds a protected name and an SSN inside a screenshot", async () => {
    const screen = createItemScreen({
      dictionary,
      ocr,
      resolve: async () => ({
        kind: "image",
        bytes: new Uint8Array(readFileSync(FIXTURE)),
      }),
    });
    const { results } = await screen.screen({
      items: [{ item_id: "shot", content_ref: "shot" }],
    });
    expect(results[0]!.verdict).toBe("hit");
    expect(results[0]!.hits!.map((h) => h.category).sort()).toEqual([
      "protected-term",
      "ssn",
    ]);
  });

  it("passes the release self-test", async () => {
    const report = await runSelfTest({ dictionary, ocr });
    expect(report.failures).toEqual([]);
  });
});
