import { describe, expect, it } from "vitest";
import { azFailure } from "../test/fake-az.js";
import { deployHarness } from "../test/fake-tf.js";
import { targetResource } from "./access/targets.js";
import { deployInfra, readInfraOutputs } from "./deploy-infra.js";
import { GENERATED_SECRETS, databaseUrl } from "./secrets.js";
import { exampleSettings } from "./test-fixtures.js";

const s = exampleSettings();

function setNames(events: string[]): string[] {
  return events
    .filter((e) => e.startsWith("az:keyvault secret set"))
    .map((e) => /--name (\S+)/.exec(e)?.[1] ?? "");
}

/** A vault that already holds every secret deployInfra manages. */
function seededVault(
  h: ReturnType<typeof deployHarness>,
  password = "Aa1-stored",
) {
  h.vaults.value = [h.outputs.keyVaultName];
  for (const n of GENERATED_SECRETS) h.secrets.set(n, `keep-${n}`);
  h.secrets.set("postgres-admin-password", password);
  h.secrets.set(
    "database-url",
    databaseUrl("ragadmin", password, h.outputs.postgresFqdn),
  );
  h.secrets.set(
    "internal-scope-jwt-secrets",
    "keep-scope-secret-web,keep-scope-secret-teams-bot",
  );
}

describe("deployInfra", () => {
  it("refuses to continue when the resource group does not exist", async () => {
    const h = deployHarness();
    h.fake.on(
      ["group", "show"],
      azFailure(["group", "show"], "ResourceGroupNotFound"),
    );
    await expect(deployInfra(s, h.deps, { planOnly: false })).rejects.toThrow(
      "create resource group rg-rag-example first (runbook §2)",
    );
    expect(h.tfx.calls).toHaveLength(0);
  });

  it("refuses to continue when the state account does not exist", async () => {
    const h = deployHarness();
    h.fake.on(
      ["storage", "account", "show"],
      azFailure(["storage", "account", "show"], "ResourceNotFound"),
    );
    await expect(deployInfra(s, h.deps, { planOnly: false })).rejects.toThrow(
      "create the Terraform state account first (runbook §2)",
    );
    expect(h.tfx.calls).toHaveLength(0);
  });

  it("opens state access before terraform init and closes every lease even when apply fails", async () => {
    const h = deployHarness();
    h.tfx.on("infra", ["apply"], new Error("apply exploded"));
    await expect(deployInfra(s, h.deps, { planOnly: false })).rejects.toThrow(
      "apply exploded",
    );

    const open = h.events.findIndex((e) =>
      e.startsWith("az:storage account update"),
    );
    const init = h.events.findIndex((e) => e.startsWith("tf:infra init"));
    expect(open).toBeGreaterThan(-1);
    expect(init).toBeGreaterThan(open);
    expect(h.events[init]).toContain(
      "-backend-config=key=example/infra.tfstate",
    );

    const stateId = targetResource("state", s, null).resourceId;
    const state = h.store.get(stateId);
    expect(
      Object.keys(state?.tags ?? {}).filter((k) => k.startsWith("rag-jit-")),
    ).toEqual([]);
    expect(
      h.events.some((e) => e.includes("--public-network-access Disabled")),
    ).toBe(true);
    for (const f of h.files.values()) expect(f.removed).toBe(true);
  });

  it("applies infra before writing any secret", async () => {
    const h = deployHarness();
    const out = await deployInfra(s, h.deps, { planOnly: false });
    expect(out?.keyVaultName).toBe(h.outputs.keyVaultName);
    const apply = h.events.findIndex((e) => e.startsWith("tf:infra apply"));
    const firstSet = h.events.findIndex((e) =>
      e.startsWith("az:keyvault secret set"),
    );
    const kvOpen = h.events.findIndex((e) =>
      e.startsWith("az:keyvault update"),
    );
    expect(apply).toBeGreaterThan(-1);
    expect(kvOpen).toBeGreaterThan(apply);
    expect(firstSet).toBeGreaterThan(kvOpen);
  });

  it("seeds every generated and derived secret on the first run", async () => {
    const h = deployHarness();
    await deployInfra(s, h.deps, { planOnly: false });
    expect(setNames(h.events).sort()).toEqual(
      [
        ...GENERATED_SECRETS,
        "database-url",
        "internal-scope-jwt-secrets",
      ].sort(),
    );
    expect(h.secrets.get("internal-scope-jwt-secrets")).toBe(
      `${h.secrets.get("scope-secret-web")},${h.secrets.get("scope-secret-teams-bot")}`,
    );
    expect(h.secrets.get("database-url")).toBe(
      databaseUrl(
        "ragadmin",
        h.secrets.get("postgres-admin-password") ?? "",
        h.outputs.postgresFqdn,
      ),
    );
  });

  it("keeps an existing generated secret and only writes missing ones", async () => {
    const h = deployHarness();
    seededVault(h);
    h.secrets.delete("parser-secret");
    await deployInfra(s, h.deps, { planOnly: false });
    expect(setNames(h.events)).toEqual(["parser-secret"]);
    expect(h.secrets.get("api-tokens")).toBe("keep-api-tokens");
  });

  it("rewrites database-url when the Postgres FQDN changes", async () => {
    const h = deployHarness();
    seededVault(h);
    h.secrets.set(
      "database-url",
      databaseUrl("ragadmin", "Aa1-stored", "old.example"),
    );
    await deployInfra(s, h.deps, { planOnly: false });
    expect(setNames(h.events)).toEqual(["database-url"]);
    expect(h.secrets.get("database-url")).toBe(
      databaseUrl("ragadmin", "Aa1-stored", h.outputs.postgresFqdn),
    );
  });

  it("reuses the stored Postgres password on re-runs", async () => {
    const h = deployHarness();
    seededVault(h, "Aa1-stored");
    await deployInfra(s, h.deps, { planOnly: false });
    const apply = h.tfx.calls.find((c) => c.args[0] === "apply");
    const secretFile = (apply?.args ?? [])
      .filter((a) => a.startsWith("-var-file="))
      .map((a) => h.files.get(a.slice("-var-file=".length))?.content ?? "")
      .find((c) => c.includes('"postgres_admin_password":'));
    expect(JSON.parse(secretFile ?? "{}")).toEqual({
      postgres_admin_password: "Aa1-stored",
    });
    expect(setNames(h.events)).toEqual([]);
  });

  it("passes the Postgres password only through a 0600 secret var file", async () => {
    const h = deployHarness();
    await deployInfra(s, h.deps, { planOnly: false });
    const password = h.secrets.get("postgres-admin-password") ?? "";
    expect(password.length).toBeGreaterThan(8);

    const apply = h.tfx.calls.find((c) => c.args[0] === "apply");
    const varFiles = (apply?.args ?? []).filter((a) =>
      a.startsWith("-var-file="),
    );
    expect(varFiles).toHaveLength(2);
    const [plain, secret] = varFiles.map((a) =>
      h.files.get(a.slice("-var-file=".length)),
    );
    expect(plain?.content).not.toContain(password);
    expect(secret?.content).toContain(password);
    expect(secret?.mode).toBe(0o600);

    const argv = [
      ...h.tfx.calls.map((c) => c.args.join(" ")),
      ...h.fake.calls.map((c) => c.join(" ")),
    ].join("\n");
    expect(argv).not.toContain(password);
    expect(h.events.join("\n")).not.toContain(password);
    for (const f of h.files.values()) expect(f.removed).toBe(true);
  });

  it("plan-only runs terraform plan and writes no secret", async () => {
    const h = deployHarness();
    const out = await deployInfra(s, h.deps, { planOnly: true });
    expect(out).toBeNull();
    const verbs = h.tfx.calls.map((c) => c.args[0]);
    expect(verbs).toContain("plan");
    expect(verbs).not.toContain("apply");
    expect(verbs).not.toContain("output");
    expect(setNames(h.events)).toEqual([]);
    for (const f of h.files.values()) expect(f.removed).toBe(true);
  });
});

describe("readInfraOutputs", () => {
  it("inits with the infra key and reads outputs inside a state lease that is closed afterwards", async () => {
    const h = deployHarness();
    const o = await readInfraOutputs(s, h.deps);
    expect(o.postgresFqdn).toBe(h.outputs.postgresFqdn);
    expect(h.tfx.lines()[0]).toContain(
      "-backend-config=key=example/infra.tfstate",
    );
    const stateId = targetResource("state", s, null).resourceId;
    expect(Object.keys(h.store.get(stateId)?.tags ?? {})).toEqual([]);
  });
});
