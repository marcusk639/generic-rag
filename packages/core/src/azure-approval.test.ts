import { describe, expect, it } from "vitest";
import type { Config } from "./config.js";
import { ComplianceError } from "./errors.js";
import {
  AZURE_APPROVAL_ROLES,
  DEFAULT_AZURE_APPROVAL_FILE,
  US_AZURE_REGIONS,
  US_GOV_AZURE_REGIONS,
  checkAzureApproval,
  readAzureApprovalRecord,
} from "./azure-approval.js";

describe("checkAzureApproval — Azure Government regions", () => {
  function govRecord(): Rec {
    return {
      ...validRecord(),
      endpoint: "https://example-tenant.openai.azure.us",
      region: "usgovvirginia",
      deploymentType: "datazone-us",
    };
  }
  function govCfg(): Config["embedding"] {
    const cfg = validCfg();
    return {
      ...cfg,
      azure: {
        ...cfg.azure!,
        endpoint: "https://example-tenant.openai.azure.us",
        region: "usgovvirginia",
        deploymentType: "datazone-us",
      },
    } as Config["embedding"];
  }

  it("approval record accepts usgovvirginia when the cloud is usgovernment and refuses it for public", () => {
    expect(() =>
      checkAzureApproval(govRecord(), govCfg(), NOW, "usgovernment"),
    ).not.toThrow();
    expect(() =>
      checkAzureApproval(govRecord(), govCfg(), NOW, "public"),
    ).toThrow(/region/);
  });

  it("refuses a commercial region when the cloud is usgovernment", () => {
    expect(() =>
      checkAzureApproval(validRecord(), validCfg(), NOW, "usgovernment"),
    ).toThrow(/region/);
  });

  it("defaults to the public cloud's regions", () => {
    expect(() => checkAzureApproval(govRecord(), govCfg(), NOW)).toThrow(
      /region/,
    );
  });

  it("lists the two Government regions", () => {
    expect([...US_GOV_AZURE_REGIONS]).toEqual([
      "usgovvirginia",
      "usgovarizona",
    ]);
  });
});

type Rec = Record<string, unknown>;

function validRecord(): Rec {
  return {
    vendor: "Microsoft",
    service: "Azure OpenAI",
    dpa: { reference: "DPA-2026-001", date: "2026-01-15" },
    endpoint: "https://example-tenant.openai.azure.com",
    deployment: "emb-large",
    model: "text-embedding-3-large",
    dimensions: 768,
    region: "eastus2",
    deploymentType: "standard",
    modifiedAbuseMonitoring: {
      reference: "MAM-2026-007",
      date: "2026-01-20",
      contentLogging: false,
    },
    disclosureBasis: {
      kind: "exception",
      citation: "Example Reg. 1.23-4",
      opinion: "counsel-memo-2026-02",
    },
    approvals: [
      { role: "partner", name: "A Partner", date: "2026-02-01" },
      { role: "counsel", name: "B Counsel", date: "2026-02-02" },
      { role: "qualified-individual", name: "C QI", date: "2026-02-03" },
    ],
    reviewDue: "2027-02-01",
  };
}

function validCfg(): Config["embedding"] {
  return {
    provider: "azure-openai",
    apiKey: "k",
    model: "text-embedding-3-large",
    dimensions: 768,
    azure: {
      endpoint: "https://example-tenant.openai.azure.com",
      deployment: "emb-large",
      apiVersion: "2024-10-21",
      region: "eastus2",
      deploymentType: "standard",
    },
  } as Config["embedding"];
}

const NOW = new Date("2026-10-26T12:00:00Z");

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ComplianceError);
    return (e as Error).message;
  }
  throw new Error("expected throw");
}

describe("constants", () => {
  it("exposes roles, default path and a non-empty US region list", () => {
    expect(AZURE_APPROVAL_ROLES).toEqual([
      "partner",
      "counsel",
      "qualified-individual",
    ]);
    expect(DEFAULT_AZURE_APPROVAL_FILE).toBe(
      "docs/compliance/vendor-azure-openai.json",
    );
    expect(US_AZURE_REGIONS).toContain("eastus2");
    expect(US_AZURE_REGIONS).not.toContain("swedencentral");
  });
});

describe("checkAzureApproval", () => {
  it("accepts a complete matching record", () => {
    expect(checkAzureApproval(validRecord(), validCfg(), NOW)).toEqual({
      warnings: [],
    });
  });

  it("accepts datazone-us deployments", () => {
    const r = { ...validRecord(), deploymentType: "datazone-us" };
    const cfg = validCfg();
    cfg.azure!.deploymentType = "datazone-us";
    expect(checkAzureApproval(r, cfg, NOW).warnings).toEqual([]);
  });

  it("accepts endpoints that differ only in form", () => {
    const r = {
      ...validRecord(),
      endpoint: "https://EXAMPLE-TENANT.openai.azure.com:443/",
    };
    expect(checkAzureApproval(r, validCfg(), NOW).warnings).toEqual([]);
  });

  it.each([
    ["endpoint", "https://other.openai.azure.com"],
    ["deployment", "other-deployment"],
    ["model", "text-embedding-3-small"],
    ["dimensions", 1536],
    ["region", "westus"],
    ["deploymentType", "datazone-us"],
  ])("rejects a different %s without echoing the value", (field, value) => {
    const r = { ...validRecord(), [field]: value };
    const msg = messageOf(() => checkAzureApproval(r, validCfg(), NOW));
    expect(msg).toContain(field);
    expect(msg).not.toContain(String(value));
  });

  it("rejects global deployments", () => {
    const r = { ...validRecord(), deploymentType: "global" };
    const cfg = validCfg();
    cfg.azure!.deploymentType = "global";
    expect(messageOf(() => checkAzureApproval(r, cfg, NOW))).toContain(
      "deploymentType",
    );
  });

  it("rejects a non-US region", () => {
    const r = { ...validRecord(), region: "swedencentral" };
    const cfg = validCfg();
    cfg.azure!.region = "swedencentral";
    const msg = messageOf(() => checkAzureApproval(r, cfg, NOW));
    expect(msg).toContain("region");
    expect(msg).not.toContain("swedencentral");
  });

  it("requires contentLogging false", () => {
    const r = validRecord();
    (r.modifiedAbuseMonitoring as Rec).contentLogging = true;
    expect(messageOf(() => checkAzureApproval(r, validCfg(), NOW))).toMatch(
      /contentLogging/,
    );
  });

  it("requires exactly one approval per role", () => {
    const missing = validRecord();
    missing.approvals = (missing.approvals as Rec[]).filter(
      (a) => a.role !== "qualified-individual",
    );
    expect(() => checkAzureApproval(missing, validCfg(), NOW)).toThrow(
      /qualified-individual/,
    );

    const dup = validRecord();
    (dup.approvals as Rec[]).push({
      role: "counsel",
      name: "D Counsel",
      date: "2026-02-04",
    });
    expect(() => checkAzureApproval(dup, validCfg(), NOW)).toThrow(/counsel/);
  });

  it("fails closed on an invalid clock", () => {
    const msg = messageOf(() =>
      checkAzureApproval(validRecord(), validCfg(), new Date(NaN)),
    );
    expect(msg).toMatch(/reviewDue/);
  });

  it("rejects a past reviewDue, accepts today, warns within 30 days", () => {
    const at = (reviewDue: string) => ({ ...validRecord(), reviewDue });
    expect(() => checkAzureApproval(at("2026-10-25"), validCfg(), NOW)).toThrow(
      /reviewDue/,
    );
    expect(checkAzureApproval(at("2026-10-26"), validCfg(), NOW)).toEqual({
      warnings: [expect.stringMatching(/reviewDue/)],
    });
    const w29 = checkAzureApproval(at("2026-11-24"), validCfg(), NOW);
    expect(w29.warnings).toHaveLength(1);
    expect(w29.warnings[0]).toMatch(/reviewDue/);
    expect(
      checkAzureApproval(at("2026-11-26"), validCfg(), NOW).warnings,
    ).toEqual([]);
  });

  it("lists every failing field at once", () => {
    const r = { ...validRecord(), deployment: "x", dimensions: 1536 };
    const msg = messageOf(() => checkAzureApproval(r, validCfg(), NOW));
    expect(msg).toContain("deployment");
    expect(msg).toContain("dimensions");
  });

  it("reports a schema failure and a mismatch together", () => {
    const r = { ...validRecord(), reviewDue: "next year", deployment: "x" };
    const msg = messageOf(() => checkAzureApproval(r, validCfg(), NOW));
    expect(msg).toContain("reviewDue");
    expect(msg).toContain("deployment");
    expect(msg).not.toContain("next year");
  });

  it("reports a schema failure in approvals alongside a mismatch", () => {
    const r = { ...validRecord(), approvals: "nope", model: "other-model" };
    const msg = messageOf(() => checkAzureApproval(r, validCfg(), NOW));
    expect(msg).toContain("approvals");
    expect(msg).toContain("model");
  });

  it("accepts an optional responseModel without comparing it to config", () => {
    const r = { ...validRecord(), responseModel: "text-embedding-3-large-2" };
    expect(checkAzureApproval(r, validCfg(), NOW).warnings).toEqual([]);
  });

  it("rejects malformed records and non-objects, naming fields only", () => {
    expect(() => checkAzureApproval(null, validCfg(), NOW)).toThrow(
      ComplianceError,
    );
    const r = { ...validRecord(), reviewDue: "next year" };
    expect(messageOf(() => checkAzureApproval(r, validCfg(), NOW))).toContain(
      "reviewDue",
    );
  });

  it("rejects when the config has no azure block", () => {
    const cfg = validCfg();
    delete cfg.azure;
    expect(() => checkAzureApproval(validRecord(), cfg, NOW)).toThrow(
      ComplianceError,
    );
  });
});

describe("readAzureApprovalRecord", () => {
  it("parses JSON from the injected reader", () => {
    expect(readAzureApprovalRecord("/x/rec.json", () => '{"a":1}')).toEqual({
      a: 1,
    });
  });

  it("throws ComplianceError without the path when missing", () => {
    const msg = messageOf(() =>
      readAzureApprovalRecord("/secret/path/rec.json", () => {
        throw new Error("ENOENT /secret/path/rec.json");
      }),
    );
    expect(msg).not.toContain("/secret/path");
  });

  it("throws ComplianceError without the path on invalid JSON", () => {
    const msg = messageOf(() =>
      readAzureApprovalRecord("/secret/path/rec.json", () => "{nope"),
    );
    expect(msg).not.toContain("/secret/path");
  });
});
