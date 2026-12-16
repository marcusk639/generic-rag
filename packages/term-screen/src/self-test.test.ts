import { describe, expect, it } from "vitest";
import { buildTermDictionary } from "./dictionary.js";
import { assertSelfTest, runSelfTest } from "./self-test.js";
import type { OcrEngine } from "./types.js";

const dictionary = buildTermDictionary([
  { first: "Avery", last: "Quillfeather" },
]);
const failingOcr: OcrEngine = {
  recognize: async () => {
    throw new Error("cannot decode");
  },
};

describe("self-test", () => {
  it("passes when every canary is caught and the control stays clean", async () => {
    const report = await runSelfTest({ dictionary, ocr: failingOcr });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.checked).toContain("protected-term");
  });

  it("is observed failing when the screen is deliberately broken", async () => {
    // Reads every image as harmless text, so an unreadable image slips through.
    const blindOcr: OcrEngine = {
      recognize: async () => ({ text: "hello world", confidence: 96 }),
    };
    const report = await runSelfTest({ dictionary, ocr: blindOcr });
    expect(report.passed).toBe(false);
    expect(report.failures).toContain("image-unreadable");
    await expect(assertSelfTest({ dictionary, ocr: blindOcr })).rejects.toThrow(
      /image-unreadable/,
    );
  });

  it("never names a protected term in its report", async () => {
    const report = await runSelfTest({ dictionary, ocr: failingOcr });
    expect(JSON.stringify(report)).not.toContain("Quillfeather");
  });
});
