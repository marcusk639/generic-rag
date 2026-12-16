import { describe, expect, it } from "vitest";
import type { Config } from "./config.js";
import { ComplianceError } from "./errors.js";
import {
  checkAzureApproval,
  checkAzureGenerationApproval,
} from "./azure-approval.js";

/**
 * Under COMPLIANCE_MODE=strict, azure-openai GENERATION — which receives
 * the full retrieved context — must be covered by the same vendor approval
 * record as azure-openai embeddings, via the record's `generation` block.
 */

type Rec = Record<string, unknown>;

function common(): Rec {
  return {
    vendor: "Microsoft",
    service: "Azure OpenAI",
    dpa: { reference: "DPA-2026-001", date: "2026-01-15" },
    endpoint: "https://example-tenant.openai.azure.com",
    region: "eastus2",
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

/** A record covering generation only (embeddings run locally). */
function generationRecord(): Rec {
  return {
    ...common(),
    generation: {
      deployment: "chat-prod",
      model: "gpt-5.4-mini",
      deploymentType: "datazone-us",
    },
  };
}

/** A record covering both embeddings and generation. */
function fullRecord(): Rec {
  return {
    ...generationRecord(),
    deployment: "emb-large",
    model: "text-embedding-3-large",
    dimensions: 768,
    deploymentType: "standard",
  };
}

function generationCfg(): NonNullable<Config["generation"]> {
  return {
    provider: "azure-openai",
    model: "gpt-5.4-mini",
    maxOutputTokens: 16_000,
    azure: {
      endpoint: "https://example-tenant.openai.azure.com",
      deployment: "chat-prod",
      apiVersion: "2024-10-21",
      auth: "managed-identity",
    },
  } as NonNullable<Config["generation"]>;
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

describe("checkAzureGenerationApproval", () => {
  it("passes a record whose generation block matches the live deployment", () => {
    expect(
      checkAzureGenerationApproval(generationRecord(), generationCfg(), NOW),
    ).toEqual({ warnings: [] });
  });

  it("does not need the embedding fields when only generation is on Azure", () => {
    const rec = generationRecord();
    expect(rec).not.toHaveProperty("dimensions");
    expect(() =>
      checkAzureGenerationApproval(rec, generationCfg(), NOW),
    ).not.toThrow();
  });

  it("refuses a record with no generation block", () => {
    const { generation: _omit, ...rec } = fullRecord();
    // Every message starts "…does not cover generation:", so assert the field
    // list itself: exactly `generation`, the missing block.
    expect(
      messageOf(() => checkAzureGenerationApproval(rec, generationCfg(), NOW)),
    ).toMatch(/does not cover generation: generation$/);
  });

  it.each([
    ["generation.deployment", { deployment: "other-chat" }],
    ["generation.model", { model: "gpt-5.5" }],
    ["generation.deploymentType", { deploymentType: "global" }],
  ])("refuses a mismatched or disallowed %s", (field, override) => {
    const rec = generationRecord();
    rec.generation = { ...(rec.generation as Rec), ...override };
    expect(
      messageOf(() => checkAzureGenerationApproval(rec, generationCfg(), NOW)),
    ).toContain(field);
  });

  it("refuses an endpoint host other than the one generation calls", () => {
    const cfg = generationCfg();
    cfg.azure!.endpoint = "https://other-tenant.openai.azure.com";
    expect(
      messageOf(() =>
        checkAzureGenerationApproval(generationRecord(), cfg, NOW),
      ),
    ).toContain("endpoint");
  });

  it("refuses a non-US region", () => {
    const rec = { ...generationRecord(), region: "westeurope" };
    expect(
      messageOf(() => checkAzureGenerationApproval(rec, generationCfg(), NOW)),
    ).toContain("region");
  });

  it("refuses a lapsed review and a missing approval role", () => {
    const rec = {
      ...generationRecord(),
      reviewDue: "2026-10-01",
      approvals: (common().approvals as Rec[]).slice(1),
    };
    const msg = messageOf(() =>
      checkAzureGenerationApproval(rec, generationCfg(), NOW),
    );
    expect(msg).toContain("reviewDue");
    expect(msg).toContain("approvals (role: partner)");
  });

  it("refuses content logging (modified abuse monitoring not in force)", () => {
    const rec = generationRecord();
    rec.modifiedAbuseMonitoring = {
      ...(rec.modifiedAbuseMonitoring as Rec),
      contentLogging: true,
    };
    expect(
      messageOf(() => checkAzureGenerationApproval(rec, generationCfg(), NOW)),
    ).toContain("modifiedAbuseMonitoring");
  });

  it("refuses when generation is not azure-openai", () => {
    const cfg = { ...generationCfg(), azure: undefined };
    expect(
      messageOf(() =>
        checkAzureGenerationApproval(generationRecord(), cfg, NOW),
      ),
    ).toContain("config.generation.azure");
  });

  it("warns when the review is due within 30 days", () => {
    const rec = { ...generationRecord(), reviewDue: "2026-11-10" };
    expect(
      checkAzureGenerationApproval(rec, generationCfg(), NOW).warnings,
    ).toHaveLength(1);
  });

  it("names fields only, never values", () => {
    const rec = generationRecord();
    rec.generation = { ...(rec.generation as Rec), deployment: "secret-name" };
    const msg = messageOf(() =>
      checkAzureGenerationApproval(rec, generationCfg(), NOW),
    );
    expect(msg).not.toContain("secret-name");
    expect(msg).not.toContain("chat-prod");
    expect(msg).not.toContain("example-tenant");
  });
});

describe("checkAzureApproval with a generation block present", () => {
  it("still validates the embedding fields exactly as before", () => {
    const embeddingCfg = {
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
    expect(checkAzureApproval(fullRecord(), embeddingCfg, NOW)).toEqual({
      warnings: [],
    });
    // A generation-only record does not satisfy the embedding check.
    expect(
      messageOf(() =>
        checkAzureApproval(generationRecord(), embeddingCfg, NOW),
      ),
    ).toContain("dimensions");
  });
});
