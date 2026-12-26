import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { APPS_LEASE_MINUTES } from "./deploy-apps.js";
import { INFRA_LEASE_MINUTES } from "./deploy-infra.js";
import { DeploySettingsSchema } from "./settings.js";
import { exampleSettings } from "./test-fixtures.js";

const ROOT = join(import.meta.dirname, "../../..");
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  "runs-on"?: string | string[];
  needs?: string | string[];
  "timeout-minutes"?: number;
  environment?: string;
  env?: Record<string, string>;
  steps: Step[];
  strategy?: {
    "fail-fast"?: boolean;
    matrix: {
      environment?: string;
      include?: {
        image: string;
        dockerfile: string;
        context: string;
        "build-args"?: string;
      }[];
    };
  };
};
type Workflow = {
  on: Record<string, unknown>;
  concurrency?: { group: string; "cancel-in-progress": boolean };
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};

const DEPLOY_PATH = ".github/workflows/azure-deploy.yml";
const SWEEP_PATH = ".github/workflows/azure-access-sweep.yml";
const ACTION_PATH = ".github/actions/azure-cli-setup/action.yml";
const deployText = read(DEPLOY_PATH);
const sweepText = read(SWEEP_PATH);
const actionText = read(ACTION_PATH);
const deploy = parse(deployText) as Workflow;
const sweep = parse(sweepText) as Workflow;
const action = parse(actionText) as {
  inputs: Record<string, { required?: boolean; default?: string }>;
  runs: { steps: Step[] };
};

/**
 * Task F2: the in-VNet runner when the repository variable says so. Final
 * review #2: the label names the dispatched environment (rag-vnet-<name>), so
 * a staging job never lands on production's runner.
 */
const VNET_RUNS_ON =
  "${{ vars.RAG_RUNNER == 'vnet' && fromJSON(format('[\"self-hosted\",\"rag-vnet-{0}\"]', inputs.environment)) || 'ubuntu-latest' }}";

const setupStep = (job: Job): Step | undefined =>
  job.steps.find((s) => s.uses === "./.github/actions/azure-cli-setup");

const IMAGES = [
  "rag-api",
  "rag-mcp",
  "rag-worker",
  "rag-web",
  "rag-teams-bot",
  "rag-parser",
  "rag-ollama-scanner",
];

function runs(job: Job): string {
  return job.steps.map((s) => s.run ?? "").join("\n");
}

describe("azure workflows", () => {
  it("requests an OIDC token and no repository secrets other than GITHUB_TOKEN", () => {
    expect(deploy.permissions["id-token"]).toBe("write");
    expect(sweep.permissions["id-token"]).toBe("write");
    for (const text of [deployText, sweepText, actionText]) {
      expect(text).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
    }
  });

  it("builds every image with an existing Dockerfile", () => {
    const rows = deploy.jobs.build!.strategy!.matrix.include!;
    expect(rows.map((r) => r.image).sort()).toEqual([...IMAGES].sort());
    for (const r of rows) {
      expect(existsSync(join(ROOT, r.dockerfile)), r.dockerfile).toBe(true);
      expect(existsSync(join(ROOT, r.context)), r.context).toBe(true);
    }
    expect(deployText).toContain("features.contentScanner");
  });

  it("tags images with the commit SHA", () => {
    expect(deployText).toMatch(
      /tags:.*\/\$\{\{ matrix\.image \}\}:\$\{\{ github\.sha \}\}/,
    );
    expect(deployText).toContain("platforms: linux/amd64");
    expect(deployText).not.toMatch(/:latest/);
    expect(runs(deploy.jobs.apps!)).toContain("--tag ${{ github.sha }}");
  });

  it("rolls out only after infra and build", () => {
    expect(deploy.jobs.apps!.needs).toEqual(
      expect.arrayContaining(["infra", "build"]),
    );
    expect(deploy.jobs.build!.needs).toBe("infra");
  });

  it("runs infra and apps in the dispatched environment", () => {
    expect(deploy.on.workflow_dispatch).toMatchObject({
      inputs: { environment: { required: true } },
    });
    expect(deploy.concurrency).toEqual({
      group: "azure-deploy-${{ inputs.environment }}",
      "cancel-in-progress": false,
    });
    for (const j of ["infra", "build", "apps"]) {
      expect(deploy.jobs[j]!.environment).toBe("${{ inputs.environment }}");
    }
  });

  it("installs Terraform without the wrapper and authenticates it with OIDC", () => {
    expect(actionText).toContain("hashicorp/setup-terraform@v3");
    expect(actionText).toContain('terraform_version: "1.17.3"');
    expect(actionText).toContain("terraform_wrapper: false");
    for (const wf of [deploy, sweep]) {
      for (const job of Object.values(wf.jobs)) {
        expect(job.env).toMatchObject({
          ARM_USE_OIDC: "true",
          ARM_CLIENT_ID: "${{ vars.AZURE_CLIENT_ID }}",
          ARM_TENANT_ID: "${{ vars.AZURE_TENANT_ID }}",
          ARM_SUBSCRIPTION_ID: "${{ vars.AZURE_SUBSCRIPTION_ID }}",
        });
        const uses = job.steps.map((s) => s.uses ?? "");
        expect(uses).toContain("./.github/actions/azure-cli-setup");
      }
    }
  });

  it("closes registry access even when the build fails", () => {
    const steps = deploy.jobs.build!.steps;
    const push = steps.findIndex((s) =>
      s.uses?.startsWith("docker/build-push"),
    );
    const close = steps.findIndex((s) =>
      /azure:access .*close acr/.test(s.run ?? ""),
    );
    expect(push).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(push);
    expect(steps[close]!.if).toMatch(/^always\(\)/);
    expect(steps[push]!.if ?? "").not.toMatch(/always\(\)/);
  });

  it("sweeps expired leases hourly in every environment", () => {
    expect(sweep.on.schedule).toEqual([{ cron: "17 * * * *" }]);
    expect(sweep.on).toHaveProperty("workflow_dispatch");
    const job = Object.values(sweep.jobs)[0]!;
    expect(job.strategy!.matrix.environment).toBe(
      "${{ fromJSON(vars.AZURE_ENVIRONMENTS) }}",
    );
    expect(job.environment).toBe("${{ matrix.environment }}");
    const r = runs(job);
    expect(r).toContain("close-expired");
    expect(r.indexOf("status")).toBeGreaterThan(r.indexOf("close-expired"));
  });

  it("gives each job more time than its longest access lease, so leases close before the runner gives up", () => {
    const t = (j: string) => deploy.jobs[j]!["timeout-minutes"] ?? 0;
    expect(t("infra")).toBe(150);
    expect(t("infra")).toBeGreaterThan(INFRA_LEASE_MINUTES);
    expect(t("apps")).toBe(300);
    expect(t("apps")).toBeGreaterThan(APPS_LEASE_MINUTES);
    expect(t("build")).toBe(90);
  });

  it("opens the registry for the whole multi-GB scanner build (90 minutes)", () => {
    const open = deploy.jobs.build!.steps.find((s) =>
      /azure:access .*open acr/.test(s.run ?? ""),
    );
    expect(open?.run).toMatch(/--minutes 90$/);
    expect(deploy.jobs.build!["timeout-minutes"]).toBeGreaterThanOrEqual(90);
  });

  it("bakes the configured scan model into the scanner image, and passes build args to no other row", () => {
    const rows = deploy.jobs.build!.strategy!.matrix.include!;
    const scanner = rows.find((r) => r.image === "rag-ollama-scanner");
    const schemaDefault = DeploySettingsSchema.parse({
      ...exampleSettings(),
      contentScanner: undefined,
    }).contentScanner.model;
    expect(scanner?.["build-args"]).toBe(
      `SCAN_MODEL=\${{ fromJSON(vars.AZURE_DEPLOY_SETTINGS).contentScanner.model || '${schemaDefault}' }}`,
    );
    for (const r of rows.filter((r) => r !== scanner)) {
      expect(r["build-args"], r.image).toBeUndefined();
    }
    const push = deploy.jobs.build!.steps.find((s) =>
      s.uses?.startsWith("docker/build-push"),
    );
    expect(push?.with?.["build-args"]).toBe("${{ matrix.build-args }}");
  });

  it("runs infra and apps on the in-VNet runner when vars.RAG_RUNNER is vnet, and tells the setup action", () => {
    for (const j of ["infra", "apps"]) {
      const job = deploy.jobs[j]!;
      expect(job["runs-on"], j).toBe(VNET_RUNS_ON);
      expect(setupStep(job)?.with?.runner, j).toBe("${{ vars.RAG_RUNNER }}");
    }
  });

  it("keeps the sweep on GitHub-hosted runners with OIDC", () => {
    for (const job of Object.values(sweep.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      expect(setupStep(job)?.with?.runner).toBeUndefined();
    }
  });

  it("runs the image build on the in-VNet runner when vars.RAG_RUNNER is vnet, and tells the setup action", () => {
    const build = deploy.jobs.build!;
    expect(build["runs-on"]).toBe(VNET_RUNS_ON);
    expect(setupStep(build)?.with?.runner).toBe("${{ vars.RAG_RUNNER }}");
  });

  it("in-VNet build opens no ACR lease: every lease and Docker step runs only off the in-VNet runner", () => {
    const build = deploy.jobs.build!;
    const hostedOnly = build.steps.filter(
      (s) =>
        /azure:access|az acr login/.test(s.run ?? "") ||
        /^docker\//.test(s.uses ?? ""),
    );
    // Today's GitHub-hosted path is still there: buildx, GHCR login, the
    // lease, az acr login, build-push, closing the lease.
    expect(hostedOnly).toHaveLength(6);
    expect(runs(build)).toMatch(/azure:access .*open acr/);
    for (const s of hostedOnly) {
      expect(s.if, s.name ?? s.uses).toContain("vars.RAG_RUNNER != 'vnet'");
      expect(s.if, s.name ?? s.uses).toContain("env.BUILD_IMAGE == 'true'");
    }
  });

  describe("the in-VNet build step (D-44, Task F3)", () => {
    const build = deploy.jobs.build!;
    const step = build.steps.find((s) => /az acr build/.test(s.run ?? ""));
    const script = step?.run ?? "";

    it("queues each image on the registry's agent pool, only on the in-VNet runner", () => {
      expect(step?.if).toBe(
        "env.BUILD_IMAGE == 'true' && vars.RAG_RUNNER == 'vnet'",
      );
      expect(script).toContain('--registry "$ACR_NAME"');
      expect(script).toContain('--agent-pool "$ACR_BUILD_POOL"');
      expect(step?.env?.ACR_NAME).toBe("${{ needs.infra.outputs.acr_name }}");
      expect(script).not.toMatch(/azure:access/);
    });

    it("pushes the same image name and tag as the GitHub-hosted path, so checkImages finds them", () => {
      // az acr build pushes <image>:<tag> to <acr_name>'s login server, which
      // is the hosted path's ${acr_login_server}/${matrix.image}:${github.sha}.
      expect(step?.env?.IMAGE).toBe("${{ matrix.image }}");
      expect(step?.env?.TAG).toBe("${{ github.sha }}");
      expect(script).toContain('--image "$IMAGE:$TAG"');
      expect(script).toContain("--platform linux/amd64");
      expect(script).not.toMatch(/:latest/);
    });

    it("builds the matrix row's Dockerfile, context and build args", () => {
      expect(step?.env).toMatchObject({
        DOCKERFILE: "${{ matrix.dockerfile }}",
        CONTEXT: "${{ matrix.context }}",
        BUILD_ARGS: "${{ matrix.build-args }}",
      });
      // az acr build resolves --file against the working directory for a
      // local context, as docker build does.
      expect(script).toContain('--file "$DOCKERFILE"');
      expect(script).toMatch(/--build-arg "\$BUILD_ARGS"/);
      expect(script).toMatch(/"\$CONTEXT"\s*$/);
    });

    it("passes every workflow value through env, never interpolated into the script", () => {
      expect(script).not.toContain("${{");
      expect(script).toMatch(/set -euo pipefail/);
    });

    it("times the ACR run out before the job does", () => {
      const seconds = Number(/--timeout (\d+)/.exec(script)?.[1]);
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThan((build["timeout-minutes"] ?? 0) * 60);
    });

    it("names the agent pool Terraform creates", () => {
      const tf = read("infra/azure/terraform/infra/build-pool.tf");
      const name =
        /resource\s+"azurerm_container_registry_agent_pool"\s+"build"\s*\{[\s\S]*?\bname\s*=\s*"([^"]+)"/.exec(
          tf,
        )?.[1];
      expect(name).toBeDefined();
      expect(build.env?.ACR_BUILD_POOL).toBe(name);
    });
  });

  it("opens leases only in the build job: infra, apps and the sweep never run azure:access open", () => {
    for (const j of ["infra", "apps"]) {
      expect(runs(deploy.jobs[j]!), j).not.toMatch(/azure:access .*\bopen\b/);
    }
    for (const job of Object.values(sweep.jobs)) {
      expect(runs(job)).not.toMatch(/azure:access .*\bopen\b/);
    }
  });

  it("signs in with the runner's managed identity in the VNet and with OIDC elsewhere, after checking the runner matches", () => {
    expect(action.inputs.runner).toMatchObject({ required: false });
    const steps = action.runs.steps;
    const check = steps.findIndex((s) =>
      (s.run ?? "").includes("RAG_RUNNER_IN_VNET"),
    );
    const mi = steps.findIndex((s) =>
      (s.run ?? "").includes("az login --identity"),
    );
    const oidc = steps.findIndex((s) => s.uses?.startsWith("azure/login@"));
    expect(check).toBe(0);
    expect(steps[mi]?.if).toBe("inputs.runner == 'vnet'");
    expect(steps[mi]?.run).toContain('--client-id "$AZURE_CLIENT_ID"');
    expect(steps[oidc]?.if).toBe("inputs.runner != 'vnet'");
    // The check fails on an unknown mode and on a runner that does not match it.
    const script = steps[check]!.run!;
    expect(script).toMatch(/vnet\)/);
    expect(script).toMatch(/exit 1/);
  });

  describe("the runner's identity is the dispatched environment's (final review #2)", () => {
    const steps = action.runs.steps;
    const mi = steps.find((s) =>
      (s.run ?? "").includes("az login --identity"),
    )!;

    function runSignIn(env: Record<string, string>) {
      const dir = mkdtempSync(join(tmpdir(), "fake-az-"));
      const log = join(dir, "calls.log");
      // A fake az: records each call, answers `account show` with the tenant.
      writeFileSync(
        join(dir, "az"),
        `#!/usr/bin/env bash\necho "$*" >> "${log}"\nif [ "$1" = account ] && [ "$2" = show ]; then echo "$FAKE_TENANT"; fi\n`,
        { mode: 0o755 },
      );
      const r = spawnSync("bash", ["-e", "-c", mi.run!], {
        env: {
          PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          SUBSCRIPTION_ID: "sub",
          TENANT_ID: "tenant",
          FAKE_TENANT: "tenant",
          AZ_CLOUD: "AzureCloud",
          ...env,
        },
        encoding: "utf8",
      });
      const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
      rmSync(dir, { recursive: true, force: true });
      return { ...r, calls };
    }

    it("passes the environment's expected ci client id from a workflow variable", () => {
      expect(action.inputs["ci-client-id"]).toMatchObject({ required: false });
      expect(mi.env?.EXPECTED_CI_CLIENT_ID).toBe("${{ inputs.ci-client-id }}");
      for (const j of ["infra", "build", "apps"]) {
        expect(setupStep(deploy.jobs[j]!)?.with?.["ci-client-id"], j).toBe(
          "${{ vars.AZURE_CI_CLIENT_ID }}",
        );
      }
    });

    it("signs in when the runner's AZURE_CLIENT_ID is the expected one", () => {
      const r = runSignIn({
        AZURE_CLIENT_ID: "ci-a",
        EXPECTED_CI_CLIENT_ID: "ci-a",
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.calls).toContain("login --identity --client-id ci-a");
    });

    it.each([
      [
        "another environment's runner",
        { AZURE_CLIENT_ID: "ci-prod", EXPECTED_CI_CLIENT_ID: "ci-staging" },
      ],
      [
        "no expected client id",
        { AZURE_CLIENT_ID: "ci-a", EXPECTED_CI_CLIENT_ID: "" },
      ],
      [
        "a runner without AZURE_CLIENT_ID",
        { AZURE_CLIENT_ID: "", EXPECTED_CI_CLIENT_ID: "ci-a" },
      ],
    ])("fails before signing in on %s", (_label, env) => {
      const r = runSignIn(env);
      expect(r.status).not.toBe(0);
      expect(r.calls).toBe("");
    });

    it("points az at the settings' cloud before the managed-identity login", () => {
      expect(mi.env?.AZ_CLOUD).toBe("${{ steps.cloud.outputs.name }}");
      const r = runSignIn({
        AZURE_CLIENT_ID: "ci-a",
        EXPECTED_CI_CLIENT_ID: "ci-a",
        AZ_CLOUD: "AzureUSGovernment",
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const lines = r.calls.trim().split("\n");
      expect(lines[0]).toBe(
        "cloud set --name AzureUSGovernment --only-show-errors",
      );
      expect(lines[1]).toContain("login --identity");
    });
  });

  describe("the sign-in targets the settings' Azure cloud (C4)", () => {
    const steps = action.runs.steps;
    const cloudIndex = steps.findIndex((s) => s.id === "cloud");
    const cloud = steps[cloudIndex]!;

    const ID_TOKEN_URL = "https://pipelines.example/idtoken/1?api-version=2.0";

    function selectCloud(
      settings: unknown,
      extraEnv: Record<string, string> = {
        ACTIONS_ID_TOKEN_REQUEST_URL: ID_TOKEN_URL,
      },
    ) {
      const dir = mkdtempSync(join(tmpdir(), "cloud-step-"));
      const file = join(dir, "settings.json");
      const out = join(dir, "output");
      const envFile = join(dir, "env");
      writeFileSync(file, JSON.stringify(settings));
      writeFileSync(out, "");
      writeFileSync(envFile, "");
      const r = spawnSync("bash", ["-e", "-c", cloud.run!], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          SETTINGS_FILE: file,
          GITHUB_OUTPUT: out,
          GITHUB_ENV: envFile,
          ...extraEnv,
        },
        encoding: "utf8",
      });
      const lines = (p: string) =>
        Object.fromEntries(
          readFileSync(p, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => {
              const i = l.indexOf("=");
              return [l.slice(0, i), l.slice(i + 1)] as [string, string];
            }),
        );
      const outputs = lines(out);
      const jobEnv = lines(envFile);
      rmSync(dir, { recursive: true, force: true });
      return { ...r, outputs, jobEnv };
    }

    // go-azure-sdk's GitHub OIDC authorizer (azurerm provider and backend)
    // adds audience=api://AzureADTokenExchange unless the request URL already
    // carries one, which an Entra US Government credential rejects.
    it("gives Terraform's own GitHub OIDC request the Government audience", () => {
      const r = selectCloud({
        cloud: { azure: "usgovernment", m365: "gcchigh" },
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.jobEnv).toEqual({
        ARM_OIDC_REQUEST_URL: `${ID_TOKEN_URL}&audience=api%3A%2F%2FAzureADTokenExchangeUSGov`,
      });
    });

    it("starts the audience query with ? when the request URL has none", () => {
      const r = selectCloud(
        { cloud: { azure: "usgovernment", m365: "gcchigh" } },
        { ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.example/idtoken/1" },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.jobEnv).toEqual({
        ARM_OIDC_REQUEST_URL:
          "https://pipelines.example/idtoken/1?audience=api%3A%2F%2FAzureADTokenExchangeUSGov",
      });
    });

    it("leaves Terraform's OIDC request alone in the public cloud", () => {
      expect(selectCloud({}).jobEnv).toEqual({});
    });

    it("sets no request URL where the job has no GitHub OIDC (the in-VNet runner)", () => {
      const r = selectCloud(
        { cloud: { azure: "usgovernment", m365: "gcchigh" } },
        {},
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.jobEnv).toEqual({});
    });

    it("runs after the settings file is written and before either sign-in", () => {
      const settingsIndex = steps.findIndex((s) => s.id === "settings");
      const miIndex = steps.findIndex((s) =>
        (s.run ?? "").includes("az login --identity"),
      );
      const oidcIndex = steps.findIndex((s) => s.uses === "azure/login@v2");
      expect(cloudIndex).toBeGreaterThan(settingsIndex);
      expect(cloudIndex).toBeLessThan(miIndex);
      expect(cloudIndex).toBeLessThan(oidcIndex);
      expect(cloud.env?.SETTINGS_FILE).toBe(
        "${{ steps.settings.outputs.path }}",
      );
    });

    it.each([
      [{}, "AzureCloud", "api://AzureADTokenExchange"],
      [
        { cloud: { azure: "public" } },
        "AzureCloud",
        "api://AzureADTokenExchange",
      ],
      [
        { cloud: { azure: "usgovernment", m365: "gcchigh" } },
        "AzureUSGovernment",
        "api://AzureADTokenExchangeUSGov",
      ],
    ])("maps %j to %s with audience %s", (settings, name, audience) => {
      const r = selectCloud(settings);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.outputs).toEqual({ name, audience });
    });

    it("refuses an unknown cloud", () => {
      const r = selectCloud({ cloud: { azure: "china" } });
      expect(r.status).not.toBe(0);
    });

    it("passes the cloud and its OIDC audience to azure/login", () => {
      const oidc = steps.find((s) => s.uses === "azure/login@v2")!;
      expect(oidc.with?.environment).toBe("${{ steps.cloud.outputs.name }}");
      expect(oidc.with?.audience).toBe("${{ steps.cloud.outputs.audience }}");
    });
  });
});
