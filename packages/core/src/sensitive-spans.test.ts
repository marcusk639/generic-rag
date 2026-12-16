import { describe, expect, it } from "vitest";
import {
  findSensitiveSpans,
  scanForSensitiveData,
  type SensitivePatternSetName,
} from "./sensitive-scanner.js";
import { SECRET_PATTERNS, findSecretSpans } from "./secret-patterns.js";

const SAMPLES = [
  "nothing to see",
  "SSN 123-45-6789 and again 987-65-4321",
  "EIN 12-3456789",
  "TIN:\n123456789",
  "Form 1040 shows $12,500 of income",
  "W-2 wages of $52,000",
  "Schedule C reports $9,000",
  "the customer owes $1,200",
  "1099-NEC for $700",
];

describe("findSensitiveSpans", () => {
  for (const sets of [
    ["us-identifiers"],
    ["us-identifiers", "us-tax"],
  ] as SensitivePatternSetName[][]) {
    it(`matches scanForSensitiveData label-for-label with ${sets.join(",")}`, () => {
      for (const text of SAMPLES) {
        const labels = [
          ...new Set(findSensitiveSpans(text, sets).map((s) => s.label)),
        ].sort();
        expect(labels, text).toEqual(
          [...scanForSensitiveData(text, sets).patterns].sort(),
        );
      }
    });
  }

  it("returns every occurrence with spans into the input", () => {
    const text = "SSN 123-45-6789 and again 987-65-4321";
    const spans = findSensitiveSpans(text).filter((s) => s.label === "SSN");
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([
      "123-45-6789",
      "987-65-4321",
    ]);
  });

  it("does not mutate the shared (stateless) pattern regexes", () => {
    const text = "123-45-6789";
    findSensitiveSpans(text);
    expect(scanForSensitiveData(text).detected).toBe(true);
    expect(scanForSensitiveData(text).detected).toBe(true);
  });
});

describe("SECRET_PATTERNS", () => {
  it("every id is a unique slug", () => {
    const ids = SECRET_PATTERNS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/);
  });

  it.each([
    ["sk-or-abc123", "openrouter-api-key"],
    ["sk-proj-" + "A".repeat(24), "openai-api-key"],
    ["sk-ant-xyz", "anthropic-api-key"],
    ["AKIA" + "ABCDEFGHIJKLMNOP", "aws-access-key"],
    ["ghp_" + "a".repeat(12), "github-personal-access-token"],
    ["AIza" + "b".repeat(35), "google-api-key"],
    ["-----BEGIN RSA PRIVATE KEY-----", "private-key-block"],
    ["postgres://u:pw@db.internal:5432/x", "database-url-with-credentials"],
  ])("detects %s as %s", (text, id) => {
    const spans = findSecretSpans(`x ${text} y`);
    expect(spans.map((s) => s.id)).toContain(id);
  });

  it("does not flag a localhost database URL", () => {
    expect(findSecretSpans("postgres://rag:rag@localhost:5432/rag")).toEqual(
      [],
    );
  });
});

describe("SECRET_PATTERNS flags", () => {
  it("no pattern is global or sticky (check-secrets calls regex.test per line)", () => {
    for (const { regex } of SECRET_PATTERNS) {
      expect(regex.flags).not.toMatch(/[gy]/);
    }
  });
});
