import { describe, expect, it } from "vitest";
import { sensitiveDetectionUpgradeNotice } from "./index.js";

type NoticeInput = Parameters<typeof sensitiveDetectionUpgradeNotice>[0];

function cfg(overrides: {
  sets?: NoticeInput["sensitivePatternSets"];
  aliases?: string[];
  complianceMode?: NoticeInput["complianceMode"];
}): NoticeInput {
  return {
    complianceMode: overrides.complianceMode ?? "none",
    sensitivePatternSets: overrides.sets ?? ["us-identifiers"],
    deprecatedEnvAliases: overrides.aliases ?? [],
  };
}

/**
 * Tax-form detection used to be always on. An existing deployment that
 * upgrades without setting SENSITIVE_PATTERN_SETS loses it silently, so boot
 * must say so whenever the deployment carries a sign that it relied on it.
 */
describe("sensitiveDetectionUpgradeNotice", () => {
  it("is silent for a fresh deployment on the defaults outside strict mode", () => {
    expect(sensitiveDetectionUpgradeNotice(cfg({}))).toBeUndefined();
  });

  it("warns under strict mode when us-tax is not enabled", () => {
    const notice = sensitiveDetectionUpgradeNotice(
      cfg({ complianceMode: "strict" }),
    );
    expect(notice).toMatch(/COMPLIANCE_MODE=strict/);
    expect(notice).toMatch(/SENSITIVE_PATTERN_SETS=us-identifiers,us-tax/);
  });

  it("is silent under strict mode once us-tax is enabled", () => {
    expect(
      sensitiveDetectionUpgradeNotice(
        cfg({
          complianceMode: "strict",
          sets: ["us-identifiers", "us-tax"],
        }),
      ),
    ).toBeUndefined();
  });

  it("names every service in the notice", () => {
    const notice = sensitiveDetectionUpgradeNotice(
      cfg({ complianceMode: "strict" }),
    );
    expect(notice).toMatch(/api, mcp and worker/);
  });

  it("warns when the deprecated GENERATION_TRI_POLICY alias is in use", () => {
    const notice = sensitiveDetectionUpgradeNotice(
      cfg({ aliases: ["GENERATION_TRI_POLICY"] }),
    );
    expect(notice).toMatch(/GENERATION_TRI_POLICY/);
  });

  it("is silent once us-tax is enabled, whatever else is set", () => {
    expect(
      sensitiveDetectionUpgradeNotice(
        cfg({
          sets: ["us-identifiers", "us-tax"],
          aliases: ["GENERATION_TRI_POLICY"],
        }),
      ),
    ).toBeUndefined();
  });
});
