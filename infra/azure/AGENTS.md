# AGENTS.md (infra/azure)

`@rag/infra-azure` deploys the rag-system monorepo to Azure: a validated settings schema, Bicep, app-spec computation and a deploy CLI.

- This package is never built. Run the CLI with tsx (`pnpm --filter @rag/infra-azure azure:deploy`); `typecheck` and `test` are the only checks.
- Bicep tests need `az bicep` installed locally.
- Real environment settings files in `environments/*.json` are gitignored. Only `environments/example.json` is committed; copy it and fill in real values.
- App rules (env vars, secrets, replicas, ingress) live in `src/app-specs/`, not in Bicep. Bicep provisions resources; the CLI computes what each app runs with.
- Settings are validated by `src/settings.ts` (`loadSettings`). Cross-field rules (strict compliance mode, feature prerequisites) are zod `superRefine` checks whose `path` names the offending field.
