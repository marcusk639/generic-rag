import { describe, expect, it } from "vitest";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { leaseTargetsFor, targetResource } from "./targets.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const sub = settings.subscriptionId;
const rg = settings.resourceGroup;

describe("targetResource", () => {
  it("maps each target to its resource from InfraOutputs and the state account from settings", () => {
    const base = `/subscriptions/${sub}/resourceGroups/${rg}/providers`;
    expect(targetResource("keyvault", settings, outputs)).toEqual({
      name: outputs.keyVaultName,
      resourceGroup: rg,
      resourceId: `${base}/Microsoft.KeyVault/vaults/${outputs.keyVaultName}`,
    });
    expect(targetResource("acr", settings, outputs).resourceId).toBe(
      `${base}/Microsoft.ContainerRegistry/registries/${outputs.acrName}`,
    );
    expect(targetResource("postgres", settings, outputs).resourceId).toBe(
      `${base}/Microsoft.DBforPostgreSQL/flexibleServers/${outputs.postgresServerName}`,
    );
    expect(targetResource("blob", settings, outputs).resourceId).toBe(
      `${base}/Microsoft.Storage/storageAccounts/${outputs.blobAccountName}`,
    );
    expect(targetResource("openai", settings, outputs).resourceId).toBe(
      `${base}/Microsoft.CognitiveServices/accounts/${outputs.openaiAccountName}`,
    );

    const state = targetResource("state", settings, null);
    expect(state.name).toBe(settings.terraformState.storageAccount);
    expect(state.resourceGroup).toBe(settings.terraformState.resourceGroup);
    expect(state.resourceId).toBe(
      `/subscriptions/${sub}/resourceGroups/${settings.terraformState.resourceGroup}/providers/Microsoft.Storage/storageAccounts/${settings.terraformState.storageAccount}`,
    );
  });

  it("github-hosted phases lease state and keyvault, and apps also acr", () => {
    expect(leaseTargetsFor("infra", false)).toEqual(["state", "keyvault"]);
    expect(leaseTargetsFor("apps", false)).toEqual([
      "state",
      "keyvault",
      "acr",
    ]);
  });

  it("in-VNet phases lease nothing", () => {
    expect(leaseTargetsFor("infra", true)).toEqual([]);
    expect(leaseTargetsFor("apps", true)).toEqual([]);
  });

  it("refuses a data-plane target without outputs", () => {
    for (const t of [
      "keyvault",
      "acr",
      "postgres",
      "blob",
      "openai",
    ] as const) {
      expect(() => targetResource(t, settings, null)).toThrow(/outputs/);
    }
  });
});
