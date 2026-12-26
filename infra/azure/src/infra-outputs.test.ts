import { describe, expect, it } from "vitest";
import { parseInfraOutputs } from "./infra-outputs.js";

function out(value: unknown, sensitive = false) {
  return { sensitive, type: "string", value };
}

function raw(overrides: Record<string, unknown> = {}) {
  return {
    acr_login_server: out("acrragexample.azurecr.io"),
    acr_name: out("acrragexample"),
    key_vault_name: out("kv-rag-example-abc123"),
    key_vault_uri: out("https://kv-rag-example-abc123.vault.azure.net/"),
    core_identity_id: out("/subscriptions/s/id-core"),
    core_identity_client_id: out("00000000-0000-0000-0000-00000000000c"),
    edge_identity_id: out("/subscriptions/s/id-edge"),
    edge_identity_client_id: out("00000000-0000-0000-0000-00000000000e"),
    core_identity_principal_id: out("00000000-0000-0000-0000-0000000000c1"),
    edge_identity_principal_id: out("00000000-0000-0000-0000-0000000000e1"),
    container_apps_environment_id: out("/subscriptions/s/cae"),
    container_apps_default_domain: out("example.eastus2.azurecontainerapps.io"),
    app_insights_connection_string: out("InstrumentationKey=abc", true),
    openai_endpoint: out("https://oai-rag-example-abc123.openai.azure.com/"),
    openai_account_name: out("oai-rag-example-abc123"),
    openai_embedding_deployment: out("text-embedding-3-large"),
    openai_generation_deployment: out("gpt-5-mini"),
    postgres_fqdn: out("psql-rag-example-abc123.postgres.database.azure.com"),
    postgres_server_name: out("psql-rag-example-abc123"),
    postgres_admin_user: out("ragadmin"),
    postgres_database: out("rag"),
    blob_account_url: out(
      "https://stragexampleabcdef12.blob.core.windows.net/",
    ),
    blob_account_name: out("stragexampleabcdef12"),
    blob_container: out("originals"),
    bot_name: out("bot-rag-example"),
    ...overrides,
  };
}

describe("parseInfraOutputs", () => {
  it("maps snake_case outputs to InfraOutputs, including sensitive ones", () => {
    const o = parseInfraOutputs(raw());
    expect(o.acrLoginServer).toBe("acrragexample.azurecr.io");
    expect(o.coreIdentityClientId).toBe("00000000-0000-0000-0000-00000000000c");
    expect(o.appInsightsConnectionString).toBe("InstrumentationKey=abc");
    expect(o.postgresAdminUser).toBe("ragadmin");
    expect(o.blobContainer).toBe("originals");
    expect(Object.keys(o)).toHaveLength(25);
    expect(o.edgeIdentityPrincipalId).toBe(
      "00000000-0000-0000-0000-0000000000e1",
    );
  });

  it("accepts an empty admin user for a server created Entra-only", () => {
    expect(
      parseInfraOutputs(raw({ postgres_admin_user: out("") }))
        .postgresAdminUser,
    ).toBe("");
  });

  it("accepts an empty bot name when the bot is off", () => {
    expect(parseInfraOutputs(raw({ bot_name: out("") })).botName).toBe("");
  });

  it("strips trailing slashes from endpoints", () => {
    const o = parseInfraOutputs(raw());
    expect(o.openaiEndpoint).toBe(
      "https://oai-rag-example-abc123.openai.azure.com",
    );
    expect(o.blobAccountUrl).toBe(
      "https://stragexampleabcdef12.blob.core.windows.net",
    );
  });

  it("rejects an OpenAI endpoint with a path", () => {
    expect(() =>
      parseInfraOutputs(
        raw({ openai_endpoint: out("https://oai-x.openai.azure.com/openai") }),
      ),
    ).toThrow(/openaiEndpoint/);
  });

  it("guarantees a trailing slash on keyVaultUri", () => {
    const o = parseInfraOutputs(
      raw({ key_vault_uri: out("https://kv-x.vault.azure.net") }),
    );
    expect(o.keyVaultUri).toBe("https://kv-x.vault.azure.net/");
  });

  it("accepts an empty connection string and generation deployment", () => {
    const o = parseInfraOutputs(
      raw({
        app_insights_connection_string: out("", true),
        openai_generation_deployment: out(""),
      }),
    );
    expect(o.appInsightsConnectionString).toBe("");
    expect(o.openaiGenerationDeployment).toBe("");
  });

  it("names the missing output", () => {
    const r: Record<string, unknown> = raw();
    delete r.postgres_fqdn;
    expect(() => parseInfraOutputs(r)).toThrow(/postgresFqdn/);
  });
});
