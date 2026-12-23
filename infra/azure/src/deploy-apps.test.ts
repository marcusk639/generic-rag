import { describe, expect, it } from "vitest";
import { START } from "../test/access-deps.js";
import { azFailure } from "../test/fake-az.js";
import { deployHarness, type DeployHarness } from "../test/fake-tf.js";
import { targetResource } from "./access/targets.js";
import {
  MigrationFailedError,
  MissingSecretsError,
  applyStages,
  deployApps,
} from "./deploy-apps.js";
import { requiredOperatorSecrets } from "./secrets.js";
import { buildAppSpecs } from "./app-specs/index.js";
import { exampleSettings } from "./test-fixtures.js";

const s = exampleSettings();
const TAG = "abc123";

/** Every secret the specs reference: generated and derived rows the infra phase seeds. */
function specSecrets(settings = s): string[] {
  return buildAppSpecs(settings, deployHarness().outputs, TAG).flatMap((a) =>
    a.secrets.map((x) => x.name),
  );
}

function ready(h: DeployHarness, settings = s): void {
  for (const n of requiredOperatorSecrets(settings)) h.secrets.set(n, "x");
  for (const n of specSecrets(settings)) h.secrets.set(n, "x");
}

const applyKeys = (h: DeployHarness): string[] =>
  h.events
    .filter((e) => e.startsWith("tf:apps init"))
    .map((e) => /key=(\S+)/.exec(e)?.[1] ?? "");

describe("deployApps", () => {
  it("stops before any apply, naming every missing operator secret", async () => {
    const h = deployHarness();
    const operator = requiredOperatorSecrets(s);
    for (const n of specSecrets()) {
      if (!operator.includes(n)) h.secrets.set(n, "x");
    }
    h.secrets.set("auth-entra-client-secret", "x");
    const err = await deployApps(s, h.outputs, TAG, h.deps).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MissingSecretsError);
    const missing = requiredOperatorSecrets(s).filter(
      (n) => n !== "auth-entra-client-secret",
    );
    expect((err as MissingSecretsError).names).toEqual(missing);
    const message = (err as Error).message;
    expect(message).toContain(
      "pnpm azure:access --settings <file> open keyvault",
    );
    for (const n of missing) {
      expect(message).toContain(
        `az keyvault secret set --vault-name ${h.outputs.keyVaultName} --name ${n} --file <path>`,
      );
    }
    expect(h.tfx.calls).toHaveLength(0);
  });

  it("stops before any apply, naming missing generated and derived secrets and pointing at --phase infra", async () => {
    const h = deployHarness();
    ready(h);
    for (const n of ["database-url", "parser-secret", "api-tokens"]) {
      h.secrets.delete(n);
    }
    const err = await deployApps(s, h.outputs, TAG, h.deps).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MissingSecretsError);
    expect([...(err as MissingSecretsError).names].sort()).toEqual([
      "api-tokens",
      "database-url",
      "parser-secret",
    ]);
    const message = (err as Error).message;
    expect(message).toContain("--phase infra");
    expect(message).not.toContain("--name database-url");
    expect(h.tfx.calls).toHaveLength(0);
  });

  it("checks every secret any spec references, operator and generated alike", async () => {
    const h = deployHarness();
    const err = await deployApps(s, h.outputs, TAG, h.deps).catch(
      (e: unknown) => e,
    );
    const expected = new Set([...requiredOperatorSecrets(s), ...specSecrets()]);
    expect(new Set((err as MissingSecretsError).names)).toEqual(expected);
  });

  it("refuses to roll out when an image tag is missing from the registry", async () => {
    const h = deployHarness();
    ready(h);
    h.fake.on(["acr", "repository", "show"], (args) => {
      if (args.includes("rag-api:abc123")) {
        throw azFailure(args, "manifest unknown");
      }
      return "";
    });
    await expect(deployApps(s, h.outputs, TAG, h.deps)).rejects.toThrow(
      "rag-api:abc123",
    );
    expect(h.tfx.calls).toHaveLength(0);
  });

  it("applies sidecars, then the migrate job, then worker, then api and mcp, then web and teams-bot, each with its own state key", async () => {
    const h = deployHarness();
    ready(h);
    await deployApps(s, h.outputs, TAG, h.deps);
    expect(applyKeys(h)).toEqual([
      "example/apps-sidecars.tfstate",
      "example/apps-migrate.tfstate",
      "example/apps-worker.tfstate",
      "example/apps-backends.tfstate",
      "example/apps-frontends.tfstate",
    ]);
    // each init is followed by its own apply before the next init
    const tfEvents = h.events.filter((e) => e.startsWith("tf:apps"));
    expect(tfEvents.map((e) => e.split(" ")[1])).toEqual([
      "init",
      "apply",
      "init",
      "apply",
      "init",
      "apply",
      "init",
      "apply",
      "init",
      "apply",
    ]);
    const migrateInit = h.events.findIndex((e) => e.includes("apps-migrate"));
    const migrateApply = h.events.findIndex(
      (e, i) => i > migrateInit && e.startsWith("tf:apps apply"),
    );
    const jobStart = h.events.findIndex((e) =>
      e.startsWith("az:containerapp job start"),
    );
    const workerInit = h.events.findIndex((e) => e.includes("apps-worker"));
    expect(migrateInit).toBeGreaterThan(-1);
    expect(migrateApply).toBe(migrateInit + 1);
    expect(jobStart).toBeGreaterThan(migrateApply);
    expect(workerInit).toBeGreaterThan(jobStart);
    for (const f of h.files.values()) expect(f.removed).toBe(true);
  });

  it("names every stage var file *.tfvars.json and opens the leases for 240 minutes", async () => {
    const h = deployHarness();
    ready(h);
    await deployApps(s, h.outputs, TAG, h.deps);
    const paths = h.tfx.calls
      .flatMap((c) => c.args)
      .filter((a) => a.startsWith("-var-file="));
    expect(paths).toHaveLength(5);
    for (const p of paths) expect(p.endsWith(".tfvars.json")).toBe(true);
    const until = new Date(START.getTime() + 240 * 60_000).toISOString();
    const opens = h.logs.filter((l) => l.includes(" open for "));
    expect(opens).toHaveLength(3);
    for (const l of opens) expect(l).toContain(`until ${until}`);
  });

  it("applies an empty stage so a disabled app is removed", async () => {
    const h = deployHarness();
    ready(h);
    const specs = buildAppSpecs(s, h.outputs, TAG).filter(
      (a) => a.name !== "rag-web" && a.name !== "rag-teams-bot",
    );
    await applyStages(s, h.outputs, specs, h.deps);
    expect(applyKeys(h)).toContain("example/apps-frontends.tfstate");
    const vars = [...h.files.values()].map(
      (f) => JSON.parse(f.content) as { apps: unknown[] },
    );
    expect(vars.some((v) => v.apps.length === 0)).toBe(true);
  });

  it("stops after a failed migrate execution and never applies the worker stage", async () => {
    const h = deployHarness();
    ready(h);
    h.fake.on(["containerapp", "job", "execution", "show"], "Failed\n");
    const err = await deployApps(s, h.outputs, TAG, h.deps).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MigrationFailedError);
    expect((err as MigrationFailedError).execution).toBe("exec-1");
    expect(applyKeys(h)).not.toContain("example/apps-worker.tfstate");
  });

  it("waits for each app's latest revision to be ready before the next stage", async () => {
    const h = deployHarness();
    ready(h);
    let polls = 0;
    h.fake.on(["containerapp", "show"], (args) => {
      const app = args[args.indexOf("-n") + 1];
      if (app === "rag-parser" && polls++ < 2) return `${app}--r2\tNone\n`;
      return `${app}--r1\t${app}--r1\n`;
    });
    await deployApps(s, h.outputs, TAG, h.deps);
    const from = h.events.findIndex((e) => e.includes("apps-sidecars"));
    const until = h.events.findIndex((e) => e.includes("apps-migrate"));
    const between = h.events.slice(from, until);
    expect(between.filter((e) => e === "sleep:10000")).toHaveLength(2);
    expect(
      between.filter((e) => e.startsWith("az:containerapp show -n rag-parser")),
    ).toHaveLength(3);
  });

  it("times out naming the app when a revision never becomes ready", async () => {
    const h = deployHarness();
    ready(h);
    h.fake.on(["containerapp", "show"], "rag-parser--r2\tNone\n");
    await expect(deployApps(s, h.outputs, TAG, h.deps)).rejects.toThrow(
      /rag-parser.*10 min|10 min.*rag-parser/,
    );
  });

  it("reports every failed smoke check at once", async () => {
    const h = deployHarness();
    ready(h);
    const domain = h.outputs.containerAppsDefaultDomain;
    h.httpStatuses.set(`https://rag-web.${domain}/api/health`, 503);
    h.httpStatuses.set(`https://rag-mcp.${domain}/health`, 500);
    const err = await deployApps(s, h.outputs, TAG, h.deps).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain("rag-web");
    expect((err as Error).message).toContain("rag-mcp");
    expect(h.httpCalls).toContain(`https://rag-teams-bot.${domain}/health`);
    expect(h.httpCalls.some((u) => u.includes("rag-api"))).toBe(false);
  });

  it("retries a health URL that times out until it answers 200", async () => {
    const h = deployHarness();
    ready(h);
    const domain = h.outputs.containerAppsDefaultDomain;
    const web = `https://rag-web.${domain}/api/health`;
    let webCalls = 0;
    const deps = {
      ...h.deps,
      httpStatus: async (url: string) => {
        if (url !== web) return 200;
        webCalls += 1;
        if (webCalls < 3)
          throw new Error("The operation was aborted due to timeout");
        return 200;
      },
    };
    await expect(deployApps(s, h.outputs, TAG, deps)).resolves.not.toThrow();
    expect(webCalls).toBe(3);
  });

  it("retries a failed stage apply once after 60 s, then gives up", async () => {
    const h = deployHarness();
    ready(h);
    let first = true;
    h.tfx.on("apps", ["apply"], () => {
      if (first) {
        first = false;
        throw new Error("role assignment not propagated");
      }
      return "";
    });
    await deployApps(s, h.outputs, TAG, h.deps);
    const applies = h.events.filter(
      (e) => e.startsWith("tf:apps apply") || e === "sleep:60000",
    );
    expect(applies[0]).toMatch(/^tf:apps apply/);
    expect(applies[1]).toBe("sleep:60000");
    expect(applies[2]).toMatch(/^tf:apps apply/);

    const h2 = deployHarness();
    ready(h2);
    h2.tfx.on("apps", ["apply"], new Error("still failing"));
    await expect(deployApps(s, h2.outputs, TAG, h2.deps)).rejects.toThrow(
      "still failing",
    );
    expect(h2.tfx.calls.filter((c) => c.args[0] === "apply")).toHaveLength(2);
    expect(applyKeys(h2)).toEqual(["example/apps-sidecars.tfstate"]);
  });

  it("closes state, Key Vault and registry access when the rollout throws", async () => {
    const h = deployHarness();
    ready(h);
    h.tfx.on("apps", ["apply"], new Error("nope"));
    await expect(deployApps(s, h.outputs, TAG, h.deps)).rejects.toThrow("nope");
    for (const t of ["state", "keyvault", "acr"] as const) {
      const r = targetResource(t, s, h.outputs);
      expect(
        Object.keys(h.store.get(r.resourceId)?.tags ?? {}).filter((k) =>
          k.startsWith("rag-jit-"),
        ),
      ).toEqual([]);
    }
    expect(
      h.events.filter(
        (e) => e.startsWith("az:tag update") && e.includes("Delete"),
      ),
    ).toHaveLength(3);
  });
});
