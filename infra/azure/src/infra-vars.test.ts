import { describe, expect, it } from "vitest";
import {
  buildInfraSecretVars,
  buildInfraVars,
  openaiSkuName,
  postgresSkuName,
} from "./infra-vars.js";
import { exampleSettings } from "./test-fixtures.js";

describe("openaiSkuName", () => {
  it("maps every deployment type to its Azure SKU", () => {
    expect(openaiSkuName("standard")).toBe("Standard");
    expect(openaiSkuName("datazone-us")).toBe("DataZoneStandard");
    expect(openaiSkuName("global")).toBe("GlobalStandard");
  });
});

describe("postgresSkuName", () => {
  it("maps the Postgres tier onto the azurerm SKU prefix", () => {
    const base = exampleSettings().postgres;
    expect(
      postgresSkuName({ ...base, tier: "Burstable", skuName: "Standard_B1ms" }),
    ).toBe("B_Standard_B1ms");
    expect(
      postgresSkuName({
        ...base,
        tier: "GeneralPurpose",
        skuName: "Standard_D2ds_v5",
      }),
    ).toBe("GP_Standard_D2ds_v5");
    expect(
      postgresSkuName({
        ...base,
        tier: "MemoryOptimized",
        skuName: "Standard_E2ds_v5",
      }),
    ).toBe("MO_Standard_E2ds_v5");
  });
});

describe("buildInfraVars", () => {
  it("carries the foundation variables and the data-service variables", () => {
    const vars = buildInfraVars(exampleSettings());
    expect(vars).toEqual({
      environment: "public",
      name: "example",
      name_salt: "",
      location: "eastus2",
      resource_group_name: "rg-rag-example",
      address_space: "10.40.0.0/16",
      deployer_principal_id: "00000000-0000-0000-0000-000000000001",
      operator_principal_ids: [],
      app_insights_enabled: true,
      teams_bot_enabled: true,
      tenant_id: "00000000-0000-0000-0000-000000000002",
      bot_app_id: "00000000-0000-0000-0000-000000000006",
      bot_gov_acceptance: false,
      openai_sku_name: "DataZoneStandard",
      embedding_capacity_k: 100,
      generation_enabled: true,
      generation_model: "gpt-5-mini",
      generation_version: "2025-08-07",
      generation_capacity_k: 100,
      generation_sku_name: "DataZoneStandard",
      postgres_sku_name: "GP_Standard_D2ds_v5",
      postgres_storage_mb: 128 * 1024,
      postgres_high_availability: false,
      postgres_geo_redundant_backup: false,
      postgres_entra_auth: false,
      postgres_password_auth: true,
      postgres_admin_password_version: 1,
      ci_runner: "github-hosted",
      ci_github_repo: "example-org/rag-system",
      ci_github_app_id: "",
      ci_github_installation_id: "",
      ci_runner_image_tag: "",
      terraform_state_account_id:
        "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-tfstate/providers/Microsoft.Storage/storageAccounts/stragtfstateexample",
    });
  });

  it("passes the in-VNet runner's GitHub App and image tag (D-43)", () => {
    const vars = buildInfraVars(
      exampleSettings({
        ci: {
          runner: "vnet",
          githubAppId: "123456",
          githubInstallationId: "7890123",
          imageTag: "2026-12-23",
        },
      }),
    );
    expect(vars).toMatchObject({
      ci_runner: "vnet",
      ci_github_repo: "example-org/rag-system",
      ci_github_app_id: "123456",
      ci_github_installation_id: "7890123",
      ci_runner_image_tag: "2026-12-23",
    });
  });

  it("settings without ci keep the GitHub-hosted runner and empty ci variables", () => {
    const vars = buildInfraVars({ ...exampleSettings(), ci: undefined });
    expect(vars).toMatchObject({
      ci_runner: "github-hosted",
      ci_github_repo: "",
      ci_github_app_id: "",
      ci_github_installation_id: "",
      ci_runner_image_tag: "",
    });
  });

  it("gives generation its own SKU when generation.deploymentType overrides the embedding's", () => {
    const vars = buildInfraVars(
      exampleSettings({
        openai: {
          deploymentType: "standard",
          generation: { deploymentType: "datazone-us" },
        },
      }),
    );
    expect(vars).toMatchObject({
      openai_sku_name: "Standard",
      generation_sku_name: "DataZoneStandard",
    });
  });

  it("passes the Azure cloud as the Terraform environment", () => {
    expect(buildInfraVars(exampleSettings()).environment).toBe("public");
    expect(
      buildInfraVars(
        exampleSettings({
          cloud: { azure: "usgovernment", m365: "gcchigh" },
          location: "usgovvirginia",
          features: { teamsBot: false },
        }),
      ).environment,
    ).toBe("usgovernment");
  });

  it("passes the operator's GCC High bot acknowledgement to Terraform", () => {
    expect(
      buildInfraVars(
        exampleSettings({
          cloud: { azure: "usgovernment", m365: "gcchigh" },
          location: "usgovvirginia",
          auth: { bot: { authType: "ClientSecret", govAcceptance: true } },
        }),
      ).bot_gov_acceptance,
    ).toBe(true);
  });

  it("passes operatorPrincipalIds as operator_principal_ids", () => {
    const ids = ["00000000-0000-0000-0000-0000000000a1"];
    expect(
      buildInfraVars(exampleSettings({ operatorPrincipalIds: ids })),
    ).toMatchObject({ operator_principal_ids: ids });
  });

  it("a deployment without the Teams bot passes empty bot variables", () => {
    const vars = buildInfraVars(
      exampleSettings({ features: { teamsBot: false } }),
    );
    expect(vars).toMatchObject({ teams_bot_enabled: false, bot_app_id: "" });
  });

  it("search-only settings disable the generation deployment", () => {
    const vars = buildInfraVars(
      exampleSettings({ openai: { generation: null } }),
    );
    expect(vars).toMatchObject({
      generation_enabled: false,
      generation_model: "",
      generation_version: "",
      generation_capacity_k: 0,
    });
  });

  it("the admin password never appears in the non-secret var file", () => {
    const pw = "Aa1-s3cr3t-value";
    expect(JSON.stringify(buildInfraVars(exampleSettings()))).not.toContain(pw);
    expect(buildInfraSecretVars(pw)).toEqual({ postgres_admin_password: pw });
  });
});
