#!/usr/bin/env bash
# rag-ci-runner job-started hook (D-43). Terraform sets
# ACTIONS_RUNNER_HOOK_JOB_STARTED to this file's path in the job's environment;
# the runner runs it after a job is assigned and before any step, and a
# non-zero exit fails the job without running it
# (https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts).
#
# Every job on this runner can read the ci identity's token from the job's
# identity endpoint, and GitHub Environment protection does not gate it. So
# only the deploy workflow on main, dispatched by hand (its only trigger), may
# run here.
set -euo pipefail

refuse() {
  echo "rag-ci-runner: refused: $1" >&2
  exit 1
}

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

repo="${RUNNER_REPOSITORY:-}"
ref="${GITHUB_WORKFLOW_REF:-}"
event="${GITHUB_EVENT_NAME:-}"

[[ -n "$repo" ]] || refuse "RUNNER_REPOSITORY is not set"
[[ "$event" == "workflow_dispatch" ]] || refuse "event '$event' is not workflow_dispatch"

suffix="/.github/workflows/azure-deploy.yml@refs/heads/main"
[[ "$ref" == *"$suffix" ]] || refuse "workflow '$ref' is not azure-deploy.yml on main"
# Repository names are case-insensitive on GitHub; the path and ref are not.
[[ "$(lower "${ref%"$suffix"}")" == "$(lower "$repo")" ]] || refuse "workflow '$ref' is not from $repo"
