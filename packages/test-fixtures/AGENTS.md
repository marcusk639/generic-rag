# AGENTS.md - @rag/test-fixtures

Deterministic, network-free fakes of the `@rag/core` provider interfaces, shared by the unit and e2e suites (`@rag/connectors`, `@rag/ingestion`, `@rag/rag`, `@rag/services`, `tests/e2e`, `tests/web-e2e`). Repo-wide rules are in [`../../AGENTS.md`](../../AGENTS.md).

- **Exports:** `FakeEmbedder` (`src/fake-embedder.ts`), the fake connector, generator and object store, and the row factories in `src/factories.ts`, all re-exported from `src/index.ts`. A new fake is unusable until it is re-exported there.
- **`FakeEmbedder` is a hashed bag-of-words, not a semantic model.** It returns 768-dim vectors to match the `chunks.embedding` column, so documents sharing words with a query rank higher. Keep it deterministic (no randomness, no network, no API key): retrieval tests assert exact ordering on it. If the column width changes, change `DIMS` here too.
- **Fakes implement the real interfaces from `@rag/core`.** When a `@rag/core` interface changes, update the fake in the same change; a fake that drifts from its interface makes tests pass against behaviour production never has.
- **This package never ships.** Only test code may import it; nothing under an app's or package's non-test `src/` should depend on it.
- **Tests:** it has no tests of its own (`vitest run --passWithNoTests`) — the only such gap in the repo; don't add more. Consumers import its `dist/`, so run `pnpm --filter @rag/test-fixtures build` after editing it.
