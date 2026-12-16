import { canaryName, type TermDictionary } from "./dictionary.js";
import { createItemScreen } from "./screen.js";
import type { HitCategory, OcrEngine, ResolvedContent } from "./types.js";

export interface SelfTestReport {
  passed: boolean;
  /** Canary ids exercised. */
  checked: string[];
  /** Canary ids that were missed. Never the canary values. */
  failures: string[];
}

interface Canary {
  content: ResolvedContent;
  /** The category that must be reported, or "clean" for the control. */
  expect: HitCategory | "clean";
}

/** Not a decodable image in any format tesseract reads. */
const GARBAGE_IMAGE = new Uint8Array([
  0x00, 0x13, 0x37, 0x42, 0xff, 0x00, 0x7f,
]);

const text = (t: string): ResolvedContent => ({ kind: "text", text: t });

/**
 * Screen seeded canaries with the real dictionary and OCR engine and confirm
 * each is caught, plus one clean control so a screen that flags everything
 * also fails. Run before each release, so the screen is observed failing on
 * purpose rather than assumed to work. All identifiers are synthetic;
 * 078-05-1120 is the SSA-voided specimen number.
 */
export async function runSelfTest(deps: {
  dictionary: TermDictionary;
  ocr: OcrEngine;
}): Promise<SelfTestReport> {
  const canaries: Record<string, Canary> = {
    ssn: { content: text("Applicant SSN 078-05-1120"), expect: "ssn" },
    "ssn-en-dash": { content: text("Applicant 078–05–1120"), expect: "ssn" },
    itin: { content: text("ITIN 912-70-1234"), expect: "itin" },
    ein: { content: text("Employer ID 12-3456789"), expect: "ein" },
    routing: { content: text("Routing number\n123456780"), expect: "bank" },
    "protected-term": {
      content: text(`Prepared for ${canaryName(deps.dictionary)} this year.`),
      expect: "protected-term",
    },
    "image-unreadable": {
      content: { kind: "image", bytes: GARBAGE_IMAGE },
      expect: "image-unreadable",
    },
    control: {
      content: text(
        "Open the project template and save it to the shared library.",
      ),
      expect: "clean",
    },
  };
  const screen = createItemScreen({
    ...deps,
    resolve: async (ref) => {
      const c = canaries[ref];
      if (!c) throw new Error("unknown canary");
      return c.content;
    },
  });
  const ids = Object.keys(canaries);
  const { results } = await screen.screen({
    items: ids.map((id) => ({ item_id: id, content_ref: id })),
  });

  const failures: string[] = [];
  results.forEach((r, i) => {
    const want = canaries[ids[i]!]!.expect;
    const ok =
      want === "clean"
        ? r.verdict === "clean"
        : (r.hits?.some((h) => h.category === want) ?? false);
    if (!ok) failures.push(ids[i]!);
  });
  return { passed: failures.length === 0, checked: ids, failures };
}

export async function assertSelfTest(
  deps: Parameters<typeof runSelfTest>[0],
): Promise<SelfTestReport> {
  const report = await runSelfTest(deps);
  if (!report.passed) {
    throw new Error(
      `term-screen self-test failed: ${report.failures.join(", ")}`,
    );
  }
  return report;
}
