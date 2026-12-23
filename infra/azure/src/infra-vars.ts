import type { DeploySettings } from "./settings.js";

type DeploymentType = DeploySettings["openai"]["deploymentType"];

const OPENAI_SKU = {
  standard: "Standard",
  "datazone-us": "DataZoneStandard",
  global: "GlobalStandard",
} as const satisfies Record<DeploymentType, string>;

const POSTGRES_TIER_PREFIX = {
  Burstable: "B",
  GeneralPurpose: "GP",
  MemoryOptimized: "MO",
} as const satisfies Record<DeploySettings["postgres"]["tier"], string>;

export function openaiSkuName(
  t: DeploymentType,
): "Standard" | "DataZoneStandard" | "GlobalStandard" {
  return OPENAI_SKU[t];
}

/** azurerm SKU: tier prefix and the size joined by `_` (`Standard_B1ms` -> `B_Standard_B1ms`). */
export function postgresSkuName(p: DeploySettings["postgres"]): string {
  return `${POSTGRES_TIER_PREFIX[p.tier]}_${p.skuName}`;
}

/**
 * ARM id of the Terraform state account (runbook section 2). It is assumed to
 * live in the deployment's subscription; the in-VNet runner (D-43) gets a
 * private endpoint to it.
 */
export function terraformStateAccountId(s: DeploySettings): string {
  const t = s.terraformState;
  return `/subscriptions/${s.subscriptionId}/resourceGroups/${t.resourceGroup}/providers/Microsoft.Storage/storageAccounts/${t.storageAccount}`;
}

/** The non-secret `infra` variables, written as one JSON var file. */
export function buildInfraVars(
  s: DeploySettings,
  passwordVersion = 1,
): Record<string, unknown> {
  const g = s.openai.generation;
  return {
    environment: s.cloud.azure,
    name: s.name,
    name_salt: s.nameSalt,
    location: s.location,
    resource_group_name: s.resourceGroup,
    address_space: s.network.addressSpace,
    deployer_principal_id: s.deployerPrincipalId,
    operator_principal_ids: s.operatorPrincipalIds,
    app_insights_enabled: s.features.appInsights,
    teams_bot_enabled: s.features.teamsBot,
    tenant_id: s.auth.tenantId,
    bot_app_id: s.features.teamsBot ? (s.auth.bot?.appId ?? "") : "",
    // Task E3: Terraform refuses the bot in usgovernment without it.
    bot_gov_acceptance: s.auth.bot?.govAcceptance ?? false,
    openai_sku_name: openaiSkuName(s.openai.deploymentType),
    embedding_capacity_k: s.openai.embeddingCapacityK,
    generation_enabled: g !== null,
    generation_model: g?.model ?? "",
    generation_version: g?.version ?? "",
    generation_capacity_k: g?.capacityK ?? 0,
    generation_sku_name: openaiSkuName(
      g?.deploymentType ?? s.openai.deploymentType,
    ),
    postgres_sku_name: postgresSkuName(s.postgres),
    postgres_storage_mb: s.postgres.storageGb * 1024,
    postgres_high_availability: s.postgres.highAvailability,
    postgres_geo_redundant_backup: s.postgres.geoRedundantBackup,
    postgres_entra_auth: s.postgres.auth === "entra",
    postgres_password_auth: s.postgres.passwordAuth,
    postgres_admin_password_version: passwordVersion,
    // D-43: the in-VNet runner job and the state account's private endpoint.
    ci_runner: s.ci?.runner ?? "github-hosted",
    ci_github_repo: s.ci?.repo ?? "",
    ci_github_app_id: s.ci?.githubAppId ?? "",
    ci_github_installation_id: s.ci?.githubInstallationId ?? "",
    ci_runner_image_tag: s.ci?.imageTag ?? "",
    terraform_state_account_id: terraformStateAccountId(s),
  };
}

/** Goes in its own 0600 temp var file, never next to the non-secret vars. */
export function buildInfraSecretVars(postgresAdminPassword: string): {
  postgres_admin_password: string;
} {
  return { postgres_admin_password: postgresAdminPassword };
}
