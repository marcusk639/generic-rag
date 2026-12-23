import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { AzureCloud } from "./cloud.js";
import type { Config } from "./config.js";
import { ComplianceError } from "./errors.js";

/**
 * US Azure regions offering `text-embedding-3-large` for standard deployments.
 *
 * Compiled from knowledge on 2026-10-26, NOT from a live lookup. It MUST be
 * verified against Azure's model-availability table before any strict
 * use. The list is deliberately short: a missing region fails closed, a wrong
 * one would let data leave the US.
 */
export const US_AZURE_REGIONS: readonly string[] = [
  "eastus",
  "eastus2",
  "northcentralus",
  "southcentralus",
  "westus",
  "westus3",
];

/**
 * Azure Government regions offering `text-embedding-3-large` (as
 * `DataZoneStandard`), checked against Microsoft Learn on 2026-12-23.
 */
export const US_GOV_AZURE_REGIONS = ["usgovvirginia", "usgovarizona"] as const;

/** The regions an approval record may name in the deployment's Azure cloud. */
function approvedRegions(cloud: AzureCloud): readonly string[] {
  return cloud === "usgovernment" ? US_GOV_AZURE_REGIONS : US_AZURE_REGIONS;
}

export const AZURE_APPROVAL_ROLES = [
  "partner",
  "counsel",
  "qualified-individual",
] as const;

/** Relative; resolved against `process.cwd()` by `readAzureApprovalRecord`. */
export const DEFAULT_AZURE_APPROVAL_FILE =
  "docs/compliance/vendor-azure-openai.json";

const WARNING_WINDOW_DAYS = 30;
const MS_PER_DAY = 86_400_000;

const text = z.string().min(1);

/** `YYYY-MM-DD` that is a real calendar date. */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  });

const deploymentType = z.enum(["standard", "datazone-us", "global"]);

/**
 * Resource-level fields: who approved sending data to which Azure OpenAI
 * resource, under what DPA and disclosure basis, until when. Shared by the
 * embedding check (top-level deployment fields) and the generation check
 * (the `generation` block).
 */
const resourceFields = {
  vendor: text,
  service: text,
  dpa: z.object({ reference: text, date: isoDate }),
  endpoint: text,
  region: text,
  modifiedAbuseMonitoring: z.object({
    reference: text,
    date: isoDate,
    contentLogging: z.literal(false),
  }),
  disclosureBasis: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("exception"), citation: text, opinion: text }),
    z.object({ kind: z.literal("consent"), procedure: text }),
  ]),
  approvals: z.array(
    z.object({ role: z.enum(AZURE_APPROVAL_ROLES), name: text, date: isoDate }),
  ),
  reviewDue: isoDate,
};

export const azureApprovalRecordSchema = z.object({
  ...resourceFields,
  deployment: text,
  model: text,
  dimensions: z.number().int().positive(),
  deploymentType,
  /** What Azure reports in the response `model` field; defaults to `model`. */
  responseModel: text.optional(),
});

/**
 * The record as the generation check reads it: the resource fields plus a
 * `generation` block naming the chat deployment the approval covers. The
 * embedding fields are not required — generation may be on Azure while
 * embeddings run locally.
 */
export const azureGenerationApprovalSchema = z.object({
  ...resourceFields,
  generation: z.object({
    deployment: text,
    model: text,
    deploymentType,
  }),
});

export type AzureApprovalRecord = z.infer<typeof azureApprovalRecordSchema>;

function hostOf(endpoint: string): string | undefined {
  try {
    return new URL(endpoint).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function utcDay(d: Date): number {
  return Math.floor(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / MS_PER_DAY,
  );
}

/**
 * Schema issues as failing field names (never values), plus the top-level keys
 * whose raw values are untrustworthy and must be skipped by the comparisons.
 */
function schemaFailures(
  schema: z.ZodType,
  record: unknown,
  failed: Set<string>,
): { raw: Record<string, unknown>; ok: (key: string) => boolean } {
  const parsed = schema.safeParse(record);
  const schemaBad = new Set<string>();
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.filter((p) => typeof p === "string");
      failed.add(path.join(".") || "record");
      schemaBad.add(String(path[0] ?? "record"));
    }
  }
  const raw: Record<string, unknown> =
    typeof record === "object" && record !== null && !Array.isArray(record)
      ? (record as Record<string, unknown>)
      : {};
  return {
    raw,
    ok: (k) => !schemaBad.has(k) && !schemaBad.has("record"),
  };
}

/** Exactly one approval per required role. */
function checkApprovalRoles(approvals: unknown, failed: Set<string>): void {
  const list = approvals as { role: string }[];
  for (const role of AZURE_APPROVAL_ROLES) {
    if (list.filter((x) => x.role === role).length !== 1) {
      failed.add(`approvals (role: ${role})`);
    }
  }
}

/** A lapsed review fails; one due within the warning window warns. */
function checkReviewDue(
  reviewDue: unknown,
  now: Date,
  failed: Set<string>,
  warnings: string[],
): void {
  const daysLeft =
    utcDay(new Date(`${String(reviewDue)}T00:00:00Z`)) - utcDay(now);
  if (!Number.isFinite(daysLeft) || daysLeft < 0) {
    failed.add("reviewDue");
  } else if (daysLeft <= WARNING_WINDOW_DAYS) {
    warnings.push(
      `Azure OpenAI approval record reviewDue is within ${WARNING_WINDOW_DAYS} days; schedule the review.`,
    );
  }
}

/**
 * Verify the vendor approval record against the live embedding config.
 * Fails closed: throws `ComplianceError` listing every failing field name
 * (never values). Returns non-fatal warnings (review due soon).
 */
export function checkAzureApproval(
  record: unknown,
  cfg: Config["embedding"],
  now: Date,
  cloud: AzureCloud = "public",
): { warnings: string[] } {
  const failed = new Set<string>();
  const warnings: string[] = [];
  // Run the comparisons on every field that validated on its own, so one
  // malformed field never hides a mismatch elsewhere.
  const { raw, ok } = schemaFailures(azureApprovalRecordSchema, record, failed);
  const azure = cfg.azure;

  if (ok("endpoint")) {
    const recordHost = hostOf(String(raw.endpoint));
    const cfgHost = azure ? hostOf(azure.endpoint) : undefined;
    if (!recordHost || !cfgHost || recordHost !== cfgHost) {
      failed.add("endpoint");
    }
  }
  if (!azure) {
    failed.add("config.azure");
  } else {
    if (ok("deployment") && raw.deployment !== azure.deployment) {
      failed.add("deployment");
    }
    if (ok("region") && raw.region !== azure.region) failed.add("region");
    if (ok("deploymentType") && raw.deploymentType !== azure.deploymentType) {
      failed.add("deploymentType");
    }
  }
  if (ok("model") && raw.model !== cfg.model) failed.add("model");
  if (ok("dimensions") && raw.dimensions !== cfg.dimensions) {
    failed.add("dimensions");
  }
  if (ok("deploymentType") && raw.deploymentType === "global") {
    failed.add("deploymentType");
  }
  if (ok("region") && !approvedRegions(cloud).includes(raw.region as string)) {
    failed.add("region");
  }

  if (ok("approvals")) checkApprovalRoles(raw.approvals, failed);
  if (ok("reviewDue")) checkReviewDue(raw.reviewDue, now, failed, warnings);

  if (failed.size > 0) {
    throw new ComplianceError(
      `Azure OpenAI vendor approval record failed validation: ${[...failed].join(", ")}`,
    );
  }
  return { warnings };
}

/** The live generation settings the record is checked against. */
export interface AzureGenerationApprovalTarget {
  model: string;
  azure?: { endpoint: string; deployment: string } | undefined;
}

/**
 * Verify the vendor approval record covers azure-openai GENERATION, which
 * receives the full retrieved context. Under strict mode it must pass like the
 * embedding check: same resource (endpoint host), a US region, no `global`
 * deployment type, a `generation` block naming the live deployment and model,
 * every approval role, and a review date not in the past. Generation has no
 * region setting, so `region` is checked against the US list only. Fails
 * closed with field names only; returns non-fatal warnings.
 */
export function checkAzureGenerationApproval(
  record: unknown,
  cfg: AzureGenerationApprovalTarget,
  now: Date,
  cloud: AzureCloud = "public",
): { warnings: string[] } {
  const failed = new Set<string>();
  const warnings: string[] = [];
  const { raw, ok } = schemaFailures(
    azureGenerationApprovalSchema,
    record,
    failed,
  );
  const azure = cfg.azure;

  if (ok("endpoint")) {
    const recordHost = hostOf(String(raw.endpoint));
    const cfgHost = azure ? hostOf(azure.endpoint) : undefined;
    if (!recordHost || !cfgHost || recordHost !== cfgHost) {
      failed.add("endpoint");
    }
  }
  if (!azure) failed.add("config.generation.azure");
  if (ok("generation")) {
    const gen = raw.generation as Record<string, unknown>;
    if (azure && gen.deployment !== azure.deployment) {
      failed.add("generation.deployment");
    }
    if (gen.model !== cfg.model) failed.add("generation.model");
    if (gen.deploymentType === "global") {
      failed.add("generation.deploymentType");
    }
  }
  if (ok("region") && !approvedRegions(cloud).includes(raw.region as string)) {
    failed.add("region");
  }
  if (ok("approvals")) checkApprovalRoles(raw.approvals, failed);
  if (ok("reviewDue")) checkReviewDue(raw.reviewDue, now, failed, warnings);

  if (failed.size > 0) {
    throw new ComplianceError(
      `Azure OpenAI vendor approval record does not cover generation: ${[...failed].join(", ")}`,
    );
  }
  return { warnings };
}

/**
 * Read and JSON-parse the approval record. Relative paths resolve against
 * `process.cwd()`. Errors never echo the path.
 */
export function readAzureApprovalRecord(
  path: string,
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
): unknown {
  let raw: string;
  try {
    raw = read(resolve(process.cwd(), path));
  } catch {
    throw new ComplianceError(
      "Azure OpenAI vendor approval record is missing or unreadable",
    );
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ComplianceError(
      "Azure OpenAI vendor approval record is not valid JSON",
    );
  }
}
