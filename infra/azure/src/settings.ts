import { readFileSync } from "node:fs";
import { US_AZURE_REGIONS, US_GOV_AZURE_REGIONS } from "@rag/core";
import { z } from "zod";

export type ServiceKey =
  | "shared" // api + mcp + worker
  | "api"
  | "mcp"
  | "worker"
  | "web"
  | "teamsBot";

const serviceKeys = [
  "shared",
  "api",
  "mcp",
  "worker",
  "web",
  "teamsBot",
] as const;

const stringMap = z.record(z.string(), z.string());
const perService = z.partialRecord(z.enum(serviceKeys), stringMap);

/**
 * A Key Vault secret name that is also a valid Container Apps secret name:
 * Key Vault allows 1-127 alphanumerics and `-`; Container Apps allows lowercase
 * alphanumerics, `-` and `.`, starting and ending alphanumeric. The intersection
 * is lowercase alphanumerics and `-`, alphanumeric at both ends, at most 127.
 */
const secretName = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,125}[a-z0-9])?$/,
    "must be a Key Vault secret name: 1-127 lowercase alphanumerics and '-', starting and ending alphanumeric",
  );
const perServiceSecrets = z.partialRecord(
  z.enum(serviceKeys),
  z.record(z.string(), secretName),
);

/** A GitHub App or installation id: a positive integer, written as a number or a digit string. */
const githubId = z
  .union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d{0,19}$/, "must be a positive integer"),
  ])
  .transform(String);

/**
 * Where CI runs (D-43). `vnet`: an event-triggered Container Apps job in the
 * environment, scaled by the KEDA github-runner scaler and registered with a
 * GitHub App (key in Key Vault as github-app-key), never a PAT.
 */
const ciSchema = z.object({
  runner: z.enum(["github-hosted", "vnet"]).default("github-hosted"),
  /** `<owner>/<name>` of the repository the runner serves. */
  repo: z
    .string()
    .regex(
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/,
      "must be <owner>/<name>",
    ),
  githubAppId: githubId.optional(),
  githubInstallationId: githubId.optional(),
  /** Tag of `rag-ci-runner` in the environment's registry (infra/azure/runner/Dockerfile). */
  imageTag: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, "must be an image tag")
    .optional(),
});

/** Adds an issue whose message names the dotted field path, so it survives ZodError stringification. */
function fieldIssue(
  ctx: z.RefinementCtx,
  path: string[],
  message: string,
): void {
  ctx.addIssue({
    code: "custom",
    path,
    message: `${path.join(".")}: ${message}`,
  });
}

export const DeploySettingsSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z0-9]{2,8}$/, "must be 2-8 lowercase alphanumerics"),
    subscriptionId: z.guid(),
    resourceGroup: z.string().min(1),
    location: z.string().min(1).default("eastus2"),
    /** AZURE_CLOUD and M365_CLOUD for the apps; `azure` also picks the Terraform environment (D-40). */
    cloud: z
      .object({
        azure: z.enum(["public", "usgovernment"]).default("public"),
        m365: z
          .enum(["commercial", "gcc", "gcchigh", "dod"])
          .default("commercial"),
      })
      .default({ azure: "public", m365: "commercial" }),
    complianceMode: z.enum(["none", "strict"]),
    deployerPrincipalId: z.guid(),
    /** People or groups who may run the CLI themselves (e.g. the first infra phase): Secrets Officer + AcrPush. */
    operatorPrincipalIds: z.array(z.guid()).default([]),
    nameSalt: z
      .string()
      .regex(/^[a-z0-9]{0,4}$/, "must be at most 4 lowercase alphanumerics")
      .default(""),
    network: z
      .object({
        addressSpace: z
          .string()
          .regex(
            /^(\d{1,3}\.){3}\d{1,3}\/16$/,
            "must be an IPv4 CIDR with a /16 prefix",
          ),
      })
      .default({ addressSpace: "10.40.0.0/16" }),
    terraformState: z.object({
      resourceGroup: z.string().min(1),
      storageAccount: z
        .string()
        .regex(
          /^[a-z0-9]{3,24}$/,
          "terraformState.storageAccount: must be 3-24 lowercase alphanumerics",
        ),
      container: z.string().min(1).default("tfstate"),
    }),
    openai: z.object({
      deploymentType: z
        .enum(["standard", "datazone-us", "global"])
        .default("datazone-us"),
      embeddingCapacityK: z.number().int().min(1),
      generation: z
        .object({
          model: z.string().min(1),
          version: z.string().min(1),
          capacityK: z.number().int().min(1),
          apiVersion: z.string().min(1).optional(),
          /** Overrides `openai.deploymentType` for this deployment only, when quota exists for one SKU but not the other. */
          deploymentType: z
            .enum(["standard", "datazone-us", "global"])
            .optional(),
        })
        .nullable(),
    }),
    postgres: z.object({
      skuName: z.string().min(1),
      tier: z.enum(["Burstable", "GeneralPurpose", "MemoryOptimized"]),
      storageGb: z.number().int().min(32),
      highAvailability: z.boolean(),
      geoRedundantBackup: z.boolean(),
      /**
       * `entra` (D-41): the apps connect as their identity's Entra role with a
       * token, and `database-url` carries no password. `core` is the server's
       * Entra administrator; the migrate job creates the `edge` role.
       */
      auth: z.enum(["password", "entra"]).default("password"),
      /** Keep password login on (the first entra apply); set false after cutover. */
      passwordAuth: z.boolean().default(true),
    }),
    apiExternal: z.boolean().default(false),
    mcpExternal: z.boolean().default(true),
    mcpAllowedOrigins: z.array(z.string()).default([]),
    features: z.object({
      appInsights: z.boolean(),
      teamsBot: z.boolean(),
      msGraph: z.boolean(),
      contentScanner: z.boolean(),
      signedUrls: z.boolean(),
      /**
       * Per-document ACLs (D-39): api and mcp get ACL_ENFORCEMENT=true and
       * the Graph app's MS_* credentials to read callers' groups. Needs
       * msGraph. Each source is still switched on with
       * POST /sources/:id/permission-enforcement.
       */
      aclEnforcement: z.boolean().default(false),
    }),
    contentScanner: z
      .object({ model: z.string().min(1) })
      .default({ model: "llama3.2:3b" }),
    auth: z.object({
      tenantId: z.guid(),
      webClientId: z.guid(),
      adminsGroupId: z.guid(),
      oidcAudience: z.string().min(1).optional(),
      graphClientId: z.guid().optional(),
      /**
       * How the Graph app authenticates (MS_AUTH). `managed-identity` needs a
       * federated credential per identity on the app registration (runbook
       * section 3) and keeps `ms-client-secret` out of Key Vault.
       */
      graphAuth: z.enum(["secret", "managed-identity"]).default("secret"),
      bot: z
        .object({
          appId: z.guid(),
          appIdUri: z.string().min(1),
          ssoScope: z.string().min(1),
          oauthConnectionName: z.string().min(1),
          /**
           * How the bot signs to Bot Framework (D-42). FederatedCredentials
           * uses the `edge` identity through a federated credential on the
           * bot app registration (runbook section 3) and keeps
           * `microsoft-app-password` out of Key Vault; ClientSecret needs it.
           */
          authType: z
            .enum(["FederatedCredentials", "ClientSecret"])
            .default("FederatedCredentials"),
          /**
           * Task E3: the bot is unverified in Azure Government / GCC High.
           * `true` acknowledges that and commits the operator to the GCC High
           * acceptance check (runbook section 13); required for the bot in
           * usgovernment, refused elsewhere. The bot and Terraform check it too.
           */
          govAcceptance: z.boolean().default(false),
        })
        .optional(),
    }),
    sensitivePatternSets: z.string().min(1).default("us-identifiers"),
    extraEgressHosts: z.array(z.string()).default([]),
    env: perService.default({}),
    secretEnv: perServiceSecrets.default({}),
    ci: ciSchema.optional(),
  })
  .superRefine((s, ctx) => {
    // Each principal gets the same role assignments; listing one twice makes the apply fail with a 409.
    const seen = new Set([s.deployerPrincipalId.toLowerCase()]);
    s.operatorPrincipalIds.forEach((id, i) => {
      if (seen.has(id.toLowerCase())) {
        fieldIssue(
          ctx,
          ["operatorPrincipalIds", String(i)],
          `${id} is listed twice (as deployerPrincipalId or another operator)`,
        );
      }
      seen.add(id.toLowerCase());
    });
    const government = s.cloud.azure === "usgovernment";
    if (government) {
      // Government offers Standard and DataZoneStandard (and provisioned
      // types), never GlobalStandard, whatever the compliance mode.
      if (s.openai.deploymentType === "global") {
        fieldIssue(
          ctx,
          ["openai", "deploymentType"],
          '"global" is not offered in Azure Government',
        );
      }
      if (s.openai.generation?.deploymentType === "global") {
        fieldIssue(
          ctx,
          ["openai", "generation", "deploymentType"],
          '"global" is not offered in Azure Government',
        );
      }
      if (!(US_GOV_AZURE_REGIONS as readonly string[]).includes(s.location)) {
        fieldIssue(
          ctx,
          ["location"],
          `"${s.location}" is not an Azure Government region (${US_GOV_AZURE_REGIONS.join(", ")})`,
        );
      }
    }
    if (s.complianceMode === "strict") {
      if (s.openai.deploymentType === "global") {
        fieldIssue(
          ctx,
          ["openai", "deploymentType"],
          '"global" is refused under strict compliance',
        );
      }
      if (s.openai.generation?.deploymentType === "global") {
        fieldIssue(
          ctx,
          ["openai", "generation", "deploymentType"],
          '"global" is refused under strict compliance',
        );
      }
      // A Government location is checked above, against the Government list.
      if (!government && !US_AZURE_REGIONS.includes(s.location)) {
        fieldIssue(
          ctx,
          ["location"],
          `"${s.location}" is not a US region (required under strict)`,
        );
      }
      if (!s.features.contentScanner) {
        fieldIssue(
          ctx,
          ["features", "contentScanner"],
          "is required under strict compliance",
        );
      }
    }
    if (s.features.teamsBot && !s.auth.bot) {
      fieldIssue(
        ctx,
        ["auth", "bot"],
        "is required when features.teamsBot is on",
      );
    }
    if (s.features.teamsBot && s.auth.bot) {
      teamsBotCloudIssues(s, ctx);
    }
    if (s.features.msGraph && !s.auth.graphClientId) {
      fieldIssue(
        ctx,
        ["auth", "graphClientId"],
        "is required when features.msGraph is on",
      );
    }
    if (s.features.aclEnforcement && !s.features.msGraph) {
      fieldIssue(
        ctx,
        ["features", "aclEnforcement"],
        "requires features.msGraph (caller groups are read through the Graph app)",
      );
    }
    if (s.ci?.runner === "vnet") {
      for (const key of [
        "githubAppId",
        "githubInstallationId",
        "imageTag",
      ] as const) {
        if (s.ci[key] === undefined) {
          fieldIssue(ctx, ["ci", key], "is required when ci.runner is vnet");
        }
      }
    }
  });

export type DeploySettings = z.infer<typeof DeploySettingsSchema>;

/**
 * The Teams bot's cloud rules (Task E3), mirrored in the bot's loadBotConfig
 * and in Terraform's bot precondition:
 *  - Teams in GCC High / DoD reaches only an Azure Government bot, and the
 *    Government bot is wired for GCC High only (DoD's token service differs);
 *  - Agents SDK 1.10.2 FederatedCredentials requests the commercial
 *    token-exchange audience, so a Government bot needs ClientSecret;
 *  - the Government bot is unverified, so it needs auth.bot.govAcceptance.
 */
function teamsBotCloudIssues(s: DeploySettings, ctx: z.RefinementCtx): void {
  const bot = s.auth.bot;
  if (!bot) return;
  if (s.cloud.azure !== "usgovernment") {
    if (s.cloud.m365 === "gcchigh" || s.cloud.m365 === "dod") {
      fieldIssue(
        ctx,
        ["cloud", "m365"],
        `${s.cloud.m365} needs cloud.azure usgovernment for the Teams bot (Teams there reaches only an Azure Government bot)`,
      );
    }
    if (bot.govAcceptance) {
      fieldIssue(
        ctx,
        ["auth", "bot", "govAcceptance"],
        "applies only to cloud.azure usgovernment; remove it",
      );
    }
    return;
  }
  if (s.cloud.m365 !== "gcchigh") {
    fieldIssue(
      ctx,
      ["cloud", "m365"],
      `must be gcchigh for the Teams bot in usgovernment (got ${s.cloud.m365}; DoD is not wired)`,
    );
  }
  if (bot.authType === "FederatedCredentials") {
    fieldIssue(
      ctx,
      ["auth", "bot", "authType"],
      'FederatedCredentials is refused in usgovernment (Agents SDK 1.10.2 requests the commercial token-exchange audience); use "ClientSecret"',
    );
  }
  if (!bot.govAcceptance) {
    fieldIssue(
      ctx,
      ["auth", "bot", "govAcceptance"],
      "must be true for features.teamsBot in usgovernment: the bot is unverified in GCC High until the acceptance check in AZURE-DEPLOYMENT.md section 13 passes",
    );
  }
}

/** Reads and validates a settings file. Throws a ZodError naming each offending field. */
export function loadSettings(path: string): DeploySettings {
  return DeploySettingsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
