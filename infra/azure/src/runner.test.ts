import { describe, expect, it } from "vitest";
import { runnerInVnet, terraformAuthEnv } from "./runner.js";

const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const ENDPOINT = "http://localhost:42356/msi/token";

describe("runnerInVnet", () => {
  it("is true only for RAG_RUNNER_IN_VNET=1", () => {
    expect(runnerInVnet({ RAG_RUNNER_IN_VNET: "1" })).toBe(true);
    expect(runnerInVnet({})).toBe(false);
    expect(runnerInVnet({ RAG_RUNNER_IN_VNET: "" })).toBe(false);
  });

  it("refuses any other value instead of guessing", () => {
    for (const v of ["0", "true", "yes", " 1", "2"]) {
      expect(() => runnerInVnet({ RAG_RUNNER_IN_VNET: v }), v).toThrow(
        /RAG_RUNNER_IN_VNET/,
      );
    }
  });
});

describe("terraformAuthEnv", () => {
  it("adds nothing off the runner (GitHub OIDC from the job env)", () => {
    expect(terraformAuthEnv({ AZURE_CLIENT_ID: CLIENT_ID })).toEqual({});
  });

  it("switches Terraform to the runner's managed identity in the VNet", () => {
    expect(
      terraformAuthEnv({
        RAG_RUNNER_IN_VNET: "1",
        AZURE_CLIENT_ID: CLIENT_ID,
        IDENTITY_ENDPOINT: ENDPOINT,
      }),
    ).toEqual({
      ARM_USE_OIDC: "false",
      ARM_USE_MSI: "true",
      ARM_CLIENT_ID: CLIENT_ID,
      ARM_MSI_ENDPOINT: ENDPOINT,
      ARM_MSI_API_VERSION: "2019-08-01",
    });
  });

  it("refuses the VNet without a GUID client id or an identity endpoint", () => {
    const base = { RAG_RUNNER_IN_VNET: "1", IDENTITY_ENDPOINT: ENDPOINT };
    expect(() => terraformAuthEnv(base)).toThrow(/AZURE_CLIENT_ID/);
    expect(() =>
      terraformAuthEnv({ ...base, AZURE_CLIENT_ID: "not-a-guid" }),
    ).toThrow(/AZURE_CLIENT_ID/);
    expect(() =>
      terraformAuthEnv({ RAG_RUNNER_IN_VNET: "1", AZURE_CLIENT_ID: CLIENT_ID }),
    ).toThrow(/IDENTITY_ENDPOINT/);
    expect(() =>
      terraformAuthEnv({
        RAG_RUNNER_IN_VNET: "1",
        AZURE_CLIENT_ID: CLIENT_ID,
        IDENTITY_ENDPOINT: "file:///etc/passwd",
      }),
    ).toThrow(/IDENTITY_ENDPOINT/);
  });
});
