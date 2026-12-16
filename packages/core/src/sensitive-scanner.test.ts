import { describe, expect, it } from "vitest";
import {
  DEFAULT_SENSITIVE_PATTERN_SETS,
  IDENTIFYING_LABELS,
  SENSITIVE_PATTERN_LABELS,
  scanForSensitiveData,
} from "./sensitive-scanner.js";

// One sample per contextual (opt-in) pattern, each with no identifier in it.
const CONTEXTUAL_SAMPLES: Array<[string, string]> = [
  ["taxpayer+amount", "The taxpayer owes $4,200 in penalties."],
  ["tax-form+amount", "Form 1120 shows net income of $500,000."],
  ["1099+amount", "1099-NEC non-employee compensation: $18,500."],
  ["W2+amount", "W-2 wages reported: $72,000."],
  ["schedule+amount", "Schedule C reports net profit of $42,000."],
];

describe("scanForSensitiveData — default pattern sets", () => {
  it("defaults to the identifier set only", () => {
    expect(DEFAULT_SENSITIVE_PATTERN_SETS).toEqual(["us-identifiers"]);
  });

  it.each(CONTEXTUAL_SAMPLES)(
    "does not emit %s unless us-tax is enabled",
    (label, text) => {
      expect(scanForSensitiveData(text).patterns).not.toContain(label);
      expect(
        scanForSensitiveData(text, ["us-identifiers", "us-tax"]).patterns,
      ).toContain(label);
    },
  );

  it("still detects every identifier with the default sets", () => {
    const { patterns } = scanForSensitiveData(
      "SSN 123-45-6789; TIN 123456789; Employer ID 12-3456789.",
    );
    expect(patterns).toEqual(["SSN", "SSN-unformatted", "EIN"]);
  });

  it("keeps identifiers on even when only us-tax is requested", () => {
    const { patterns } = scanForSensitiveData(
      "SSN 123-45-6789; taxpayer owes $1,000.",
      ["us-tax"],
    );
    expect(patterns).toEqual(["SSN", "taxpayer+amount"]);
  });

  it("reports labels in the same order whatever order the sets are listed", () => {
    const text =
      "SSN 123-45-6789; taxpayer owes $1,000; Form 1040 line 15: $80,000.";
    expect(
      scanForSensitiveData(text, ["us-tax", "us-identifiers"]).patterns,
    ).toEqual(
      scanForSensitiveData(text, ["us-identifiers", "us-tax"]).patterns,
    );
  });

  // The label list is what audit lines and the identifying/contextual split
  // are keyed on. Its order is the pre-split scanner's order exactly.
  it("exposes the pre-split label order", () => {
    expect(SENSITIVE_PATTERN_LABELS).toEqual([
      "SSN",
      "SSN-unformatted",
      "EIN",
      "taxpayer+amount",
      "tax-form+amount",
      "1099+amount",
      "W2+amount",
      "schedule+amount",
    ]);
  });

  it("classifies only the always-on set as identifying", () => {
    expect([...IDENTIFYING_LABELS].sort()).toEqual(
      ["EIN", "SSN", "SSN-unformatted"].sort(),
    );
  });
});
