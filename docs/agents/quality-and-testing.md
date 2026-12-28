---
title: Quality and testing guide for coding agents
status: current
last_verified: 2026-12-28
answers: What the git hooks enforce, the quality gates, and the test-first rules specific to this repo.
---

# Quality and testing guide for coding agents

## Enforced by hooks

Every contributor gets these through `pnpm install` → husky:

- **Pre-commit:** Prettier + ESLint on staged files (lint-staged), a secret scan (`scripts/check-secrets.mjs`) and the 800-line file cap (`scripts/check-file-sizes.mjs`).
- **Pre-push:** `pnpm -r build && pnpm -r --filter '!@rag/*e2e' run test`, skipped when `.test-passed` matches HEAD. Both `@rag/e2e` and `@rag/web-e2e` are excluded because they need Docker; they run via `pnpm e2e` and CI instead.

## Quality gates

- **800-line hard cap per source file.** The hook blocks commits that stage a violating file. `packages/db/src/queries.ts` is grandfathered; shrink it, never extend the grandfather list. Approaching the cap means split by responsibility.
- **No secrets in source.** API keys, tokens and private-key blocks block the commit. Secrets belong in `.env` (template: `env.example`), which agents never edit.
- **Validate all external input at boundaries with zod.**
- **Log via pino, never `console.*`.**

## Test-first

New features and bug fixes are test-first:

- Write the failing test next to the source file (`foo.ts` → `foo.test.ts` in the same directory), run it with `pnpm --filter @rag/<pkg> test -- <name>`, and confirm it fails for the right reason before implementing.
- Bug fixes MUST start with a regression test reproducing the bug.
- Do not use `--passWithNoTests` to dodge coverage for new packages. `packages/test-fixtures` is the only existing gap; don't add more.
- Connector changes: unit-test cursor/pagination/delta logic directly; the e2e suite only covers connectors black-box.
- Retrieval-affecting changes (chunking, embeddings, RRF, parser, prompts) additionally require the eval harness: run `pnpm eval` before shipping.
