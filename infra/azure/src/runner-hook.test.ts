import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Final review #1: the in-VNet runner's identity endpoint hands any job on it
 * the `ci` identity's token. The job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED,
 * baked into the image, set by Terraform) runs before any step and refuses
 * every job that is not azure-deploy.yml on main, dispatched by hand.
 */

const ROOT = join(import.meta.dirname, "../../..");
const RUNNER_DIR = join(ROOT, "infra/azure/runner");
const HOOK = join(RUNNER_DIR, "job-started.sh");
const ENTRYPOINT = join(RUNNER_DIR, "entrypoint.sh");
const HOOK_PATH = "/opt/rag-runner/job-started.sh";
const REPO = "example-org/rag-system";
const DEPLOY_REF = `${REPO}/.github/workflows/azure-deploy.yml@refs/heads/main`;

function runHook(env: Record<string, string>) {
  // The runner runs a .sh hook as `bash -e <path>`.
  return spawnSync("bash", ["-e", HOOK], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    encoding: "utf8",
  });
}

const allowed = {
  RUNNER_REPOSITORY: REPO,
  GITHUB_WORKFLOW_REF: DEPLOY_REF,
  GITHUB_EVENT_NAME: "workflow_dispatch",
};

const shellcheck = spawnSync("shellcheck", ["--version"]).status === 0;

describe("runner job-started hook", () => {
  it("lets azure-deploy.yml on main, dispatched by hand, run", () => {
    const r = runHook(allowed);
    expect(r.status, r.stderr).toBe(0);
  });

  it("compares the repository case-insensitively, as GitHub does", () => {
    const r = runHook({
      ...allowed,
      GITHUB_WORKFLOW_REF: DEPLOY_REF.replace(REPO, "Example-Org/RAG-System"),
    });
    expect(r.status, r.stderr).toBe(0);
  });

  it.each([
    [
      "another workflow",
      {
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ci.yml@refs/heads/main`,
      },
    ],
    [
      "the deploy workflow on another branch",
      {
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/azure-deploy.yml@refs/heads/feature`,
      },
    ],
    [
      "the deploy workflow from a pull request ref",
      {
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/azure-deploy.yml@refs/pull/1/merge`,
      },
    ],
    [
      "the deploy workflow at a tag named main",
      {
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/azure-deploy.yml@refs/tags/main`,
      },
    ],
    [
      "a copy of the workflow in another repository",
      {
        GITHUB_WORKFLOW_REF:
          "evil-org/rag-system/.github/workflows/azure-deploy.yml@refs/heads/main",
      },
    ],
    [
      "a nested path ending in the deploy workflow",
      {
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/x/.github/workflows/azure-deploy.yml@refs/heads/main`,
      },
    ],
    [
      "a case-changed workflow file name",
      {
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/AZURE-DEPLOY.yml@refs/heads/main`,
      },
    ],
    ["a push event", { GITHUB_EVENT_NAME: "push" }],
    ["a pull_request event", { GITHUB_EVENT_NAME: "pull_request" }],
    ["a missing event name", { GITHUB_EVENT_NAME: "" }],
    ["a missing workflow ref", { GITHUB_WORKFLOW_REF: "" }],
    ["a runner without RUNNER_REPOSITORY", { RUNNER_REPOSITORY: "" }],
  ])("refuses %s before any step runs", (_label, override) => {
    const r = runHook({ ...allowed, ...override });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/refused/);
  });

  it("is baked into the image outside the runner directory, owned by root", () => {
    const dockerfile = readFileSync(join(RUNNER_DIR, "Dockerfile"), "utf8");
    // COPY without --chown leaves it root-owned, so the runner user cannot edit it.
    expect(dockerfile).toMatch(
      new RegExp(`^COPY --chmod=0755 job-started\\.sh ${HOOK_PATH}$`, "m"),
    );
    expect(HOOK_PATH).not.toMatch(/actions-runner/);
  });

  it("the entrypoint refuses to start a runner without the hook", () => {
    const r = spawnSync("bash", [ENTRYPOINT], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(r.status).toBe(64);
    expect(r.stderr).toMatch(/ACTIONS_RUNNER_HOOK_JOB_STARTED/);
  });

  it("Terraform sets the hook path in the job's environment", () => {
    const main = readFileSync(
      join(ROOT, "infra/azure/terraform/modules/ci-runner/main.tf"),
      "utf8",
    );
    expect(main).toMatch(
      new RegExp(`ACTIONS_RUNNER_HOOK_JOB_STARTED\\s*=\\s*"${HOOK_PATH}"`),
    );
  });

  it.skipIf(!shellcheck)("passes shellcheck", () => {
    const r = spawnSync("shellcheck", [HOOK, ENTRYPOINT], { encoding: "utf8" });
    expect(r.status, r.stdout).toBe(0);
  });
});
