# AGENTS.md (infra/azure)

`@rag/infra-azure` deploys the rag-system monorepo to Azure: a validated settings schema, Terraform, app-spec computation and a deploy CLI.

- The operator runbook is [`docs/operations/AZURE-DEPLOYMENT.md`](../../docs/operations/AZURE-DEPLOYMENT.md): prerequisites, access leases, first deploy, rollback and rotation.
- This package is never built. Run the CLI with tsx (`pnpm --filter @rag/infra-azure azure:deploy`); `typecheck` and `test` are the only checks.
- Terraform lives in `terraform/` (root modules `infra`, later `apps`; shared `modules/`). `terraform test` needs Terraform >= 1.11 on PATH; `test/terraform.test.ts` runs it (skipped when Terraform is absent unless `REQUIRE_TERRAFORM=1`). Run `terraform fmt -recursive` after edits.
- Real environment settings files in `environments/*.json` are gitignored. Only `environments/example.json` is committed; copy it and fill in real values.
- App rules (env vars, secrets, replicas, ingress) live in `src/app-specs/`, not in Terraform. Terraform provisions resources; the CLI computes what each app runs with.
- Settings are validated by `src/settings.ts` (`loadSettings`). Cross-field rules (strict compliance mode, feature prerequisites) are zod `superRefine` checks whose `path` names the offending field.
