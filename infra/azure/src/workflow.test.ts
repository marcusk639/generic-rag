import { existsSync, readFileSync } from "node:fs";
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
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
};
type Job = {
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
});
