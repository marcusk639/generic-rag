import type { AppSpec, AppVolume, EnvVar } from "../app-spec.js";
import type { InfraOutputs } from "../infra-outputs.js";
import type { DeploySettings, ServiceKey } from "../settings.js";

export const SCANNER_APP = "rag-ollama-scanner";

/** Prefix of the Teams bot's Agents SDK connection settings (D-42). */
export const BOT_SETTINGS = "connections__serviceConnection__settings__";

/** Env keys whose value is always a Key Vault reference, never a literal. */
export const SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "PARSER_SECRET",
  "API_TOKENS",
  "INTERNAL_SCOPE_JWT_SECRETS",
  "INTERNAL_SCOPE_JWT_SECRET",
  "AUTH_SECRET",
  "AUTH_ENTRA_CLIENT_SECRET",
  "MS_CLIENT_SECRET",
  "connections__serviceConnection__settings__clientSecret",
] as const;

/** compose.prod.yml env keys that are deliberately not emitted on Azure, with the reason. */
export const NOT_ON_AZURE: Record<string, string> = {
  connections__serviceConnection__settings__clientSecret:
    "the bot signs with the edge identity unless auth.bot.authType is ClientSecret",
  GEMINI_API_KEY: "models run on Azure OpenAI",
  OPENAI_API_KEY: "models run on Azure OpenAI",
  AZURE_OPENAI_API_KEY: "refused under managed identity",
  GENERATION_API_KEY: "refused under managed identity",
  GENERATION_BASE_URL: "refused with azure-openai",
  OBJECT_STORE_BUCKET: "s3 provider only",
  OBJECT_STORE_ENDPOINT: "s3 provider only",
  OBJECT_STORE_REGION: "s3 provider only",
  OBJECT_STORE_ACCESS_KEY_ID: "s3 provider only",
  OBJECT_STORE_SECRET_ACCESS_KEY: "s3 provider only",
  OBJECT_STORE_FORCE_PATH_STYLE: "s3 provider only",
  OBJECT_STORE_AZURE_CONNECTION_STRING: "refused in production",
  AZURE_OPENAI_APPROVAL_FILE: "the default path is the mount point",
  HF_CACHE_DIR: "set by the image's ENV",
  PYTHONUNBUFFERED: "set by the image's ENV",
  GOOGLE_CLIENT_ID: "opt-in through settings.env/secretEnv",
  GOOGLE_CLIENT_SECRET: "opt-in through settings.env/secretEnv",
  GOOGLE_REFRESH_TOKEN: "opt-in through settings.env/secretEnv",
  API_PRINCIPALS: "opt-in through settings.env/secretEnv",
  RAG_API_STATIC_FALLBACK_TOKEN: "opt-in through settings.env/secretEnv",
  PORT: "Container Apps injects none; the bot defaults to 3978",
  OBJECT_STORE_KEY_PREFIX:
    "no prefix; empty values are never emitted (use settings.env.shared if wanted)",
  MCP_ALLOWED_ORIGINS:
    "emitted only from a non-empty settings.mcpAllowedOrigins; the compose default is empty",
};

export const plain = (name: string, value: string): EnvVar => ({
  name,
  value,
});
export const secret = (name: string, secretRef: string): EnvVar => ({
  name,
  secretRef,
});

/**
 * The Graph app's credentials (features.msGraph). With managed identity the
 * app's own identity (`identityClientId`) signs the token request through a
 * federated credential, so no client secret is emitted.
 */
export function graphEnv(
  s: {
    auth: {
      tenantId: string;
      graphClientId?: string | undefined;
      graphAuth: "secret" | "managed-identity";
    };
  },
  identityClientId: string,
): EnvVar[] {
  if (!s.auth.graphClientId) {
    throw new Error("features.msGraph is on but auth.graphClientId is unset");
  }
  const env = [
    plain("MS_TENANT_ID", s.auth.tenantId),
    plain("MS_CLIENT_ID", s.auth.graphClientId),
    plain("MS_AUTH", s.auth.graphAuth),
  ];
  return s.auth.graphAuth === "managed-identity"
    ? [...env, plain("MS_MANAGED_IDENTITY_CLIENT_ID", identityClientId)]
    : [...env, secret("MS_CLIENT_SECRET", "ms-client-secret")];
}

/** The cloud profile (D-40) for every Node app: api, mcp, worker, migrate, web and teams-bot. */
export function cloudEnv(s: {
  cloud: { azure: string; m365: string };
}): EnvVar[] {
  return [
    plain("AZURE_CLOUD", s.cloud.azure),
    plain("M365_CLOUD", s.cloud.m365),
  ];
}

export function imageRef(
  outputs: InfraOutputs,
  repo: string,
  tag: string,
): string {
  return `${outputs.acrLoginServer}/${repo}:${tag}`;
}

export const COMPLIANCE_VOLUME: AppVolume = {
  name: "compliance",
  mountPath: "/app/docs/compliance",
  files: [
    {
      secretRef: "compliance-vendor-dpa-azure-openai",
      path: "vendor-dpa-azure-openai.md",
    },
    {
      secretRef: "compliance-vendor-azure-openai",
      path: "vendor-azure-openai.json",
    },
  ],
};

/** Every secretRef used by env and volumes, deduped in first-use order. */
export function secretsOf(
  env: EnvVar[],
  volumes: AppVolume[],
): { name: string }[] {
  const names = [
    ...env.flatMap((e) => (e.secretRef ? [e.secretRef] : [])),
    ...volumes.flatMap((v) => v.files.map((f) => f.secretRef)),
  ];
  return [...new Set(names)].map((name) => ({ name }));
}

/**
 * Appends the operator's `settings.env` / `settings.secretEnv` for `keys`
 * (`shared` first, then the app's own). A key the spec already sets throws.
 */
export function withOperatorEnv(
  base: EnvVar[],
  settings: DeploySettings,
  keys: ServiceKey[],
): EnvVar[] {
  const out = [...base];
  const taken = new Set(base.map((e) => e.name));
  const add = (
    section: "env" | "secretEnv",
    key: ServiceKey,
    name: string,
    entry: EnvVar,
  ): void => {
    if (taken.has(name)) {
      throw new Error(
        `settings.${section}.${key}.${name} collides with an env var this deployment already sets`,
      );
    }
    taken.add(name);
    out.push(entry);
  };
  for (const key of keys) {
    for (const [name, value] of Object.entries(settings.env[key] ?? {})) {
      if ((SECRET_ENV_KEYS as readonly string[]).includes(name)) {
        throw new Error(
          `settings.env.${key}.${name} is a secret; put it in settings.secretEnv as a Key Vault secret name`,
        );
      }
      add("env", key, name, plain(name, value));
    }
    for (const [name, ref] of Object.entries(settings.secretEnv[key] ?? {})) {
      add("secretEnv", key, name, secret(name, ref));
    }
  }
  return out;
}

export type SpecDraft = Omit<AppSpec, "secrets">;

/** Adds the deduped `secrets` list. */
export function finalize(draft: SpecDraft): AppSpec {
  return { ...draft, secrets: secretsOf(draft.env, draft.volumes) };
}
