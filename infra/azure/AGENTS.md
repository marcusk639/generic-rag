# AGENTS.md (infra/azure)

`@rag/infra-azure` deploys the rag-system monorepo to Azure: a validated settings schema, Terraform, app-spec computation and a deploy CLI.

- The operator runbook is [`docs/operations/AZURE-DEPLOYMENT.md`](../../docs/operations/AZURE-DEPLOYMENT.md): prerequisites, access leases, first deploy, rollback and rotation.
- This package has no build step: the CLI runs from source with tsx at runtime (`pnpm --filter @rag/infra-azure azure:deploy`, `azure:access`); `typecheck` and `test` are its checks. Its workspace dependencies (`@rag/core`) resolve to their built `dist/`, so build them first with `pnpm --filter "@rag/infra-azure..." run build`, which is what the `.github/actions/azure-cli-setup` composite action does.
- Terraform lives in `terraform/`: two root modules, `infra` (network, identities, data services, the Container Apps environment) and `apps` (the Container Apps and the migrate job, one state per rollout stage), plus shared `modules/`. `terraform test` needs Terraform >= 1.11 on PATH; `test/terraform.test.ts` runs it (skipped when Terraform is absent unless `REQUIRE_TERRAFORM=1`). Run `terraform fmt -recursive` after edits.
- Real environment settings files in `environments/*.json` are gitignored. Only `environments/example.json` is committed; copy it and fill in real values.
- App rules (env vars, secrets, replicas, ingress) live in `src/app-specs/`, not in Terraform. Terraform provisions resources; the CLI computes what each app runs with.
- Settings are validated by `src/settings.ts` (`loadSettings`). Cross-field rules (strict compliance mode, feature prerequisites) are zod `superRefine` checks whose `path` names the offending field.
