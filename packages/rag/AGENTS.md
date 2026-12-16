# AGENTS.md - packages/rag

`@rag/rag` holds the pluggable RAG internals: embedding providers, chunkers, hybrid retrieval and reranking, generation, model prompts, the parser client, object storage and audit sinks. Repo-wide rules are in [`../../AGENTS.md`](../../AGENTS.md); contracts live in `@rag/core`, this package only implements them.

- **New embedding provider:** follow [Adding a new embedding provider](#adding-a-new-embedding-provider) below (implement `EmbeddingProvider`, add a case in `src/embeddings/factory.ts`, extend the `Config` enum in `@rag/core`). Apps never `new` a provider; they call `createEmbeddingProvider`. Copy `src/embeddings/gemini.ts` plus its test for a hosted provider.
- **Hosted providers must honour `egressPolicy`**, and the factory refuses every hosted provider except an approved `azure-openai` under `COMPLIANCE_MODE=strict`. `src/embeddings/egress-compliance.test.ts` and `factory.test.ts` pin this; do not loosen either to make a new provider pass.
- **Generation providers** are built by `createGenerator` in `src/generation/generator.ts`: `azure-openai` (the `env.example` default; `src/generation/azure-openai-generator.ts`), `gemini`, `openai` and `claude`. Pre-flight screening, prompt assembly and the truncation notice are shared in `src/generation/generator-shared.ts`; the managed-identity token helper is `src/azure-identity.ts`. Reuse those helpers in a new generator, and honour `egressPolicy` like the others.
- **Prompts are exact model input.** `src/prompts/*.md` are Prettier-ignored (`.prettierignore`), loaded at module load by `loadPrompt`, and copied to `dist/prompts/` by `scripts/copy-prompts.mjs`, which copies only top-level `.md` files. Rebuild this package after editing one, and register any new file in `PROMPT_NAMES` in `src/prompts/index.ts`.
- **Editing persona / safety-floor / native / closing prompts** fails `src/prompts/compose.test.ts` on purpose: bump `PROMPT_BUNDLE_VERSION` in `src/prompts/compose.ts`, update the pinned hash in the test, and review the golden snapshot diff in `src/prompts/__snapshots__/`. Audit rows replay a prompt from that version, so an unbumped change makes old rows unreproducible.
- **`renderPrompt` throws** on a placeholder with no value and on a value with no placeholder. Consumer text is concatenated in `compose.ts`, never rendered, so `{{...}}` in it stays literal. Keep it that way.
- **`Retriever.search(query, authz)` takes the `AuthorizationScope` as a mandatory positional argument.** Never make it optional or fold it into `query`; an empty `enforcedSourceIds` must return zero rows (`src/retrieval/retriever.ts`). A reranker failure degrades to the RRF order and must never fail the query.
- **Chunks are clamped before `embedBatch`.** `MAX_EMBEDDING_TOKENS` in `src/chunking/token-clamp.ts` (1700) is a provider-agnostic safety net sized under Gemini's 2048-token input limit, because an over-limit chunk fails mid-sync after credits are spent. Do not raise it without re-checking every provider.
- **Local embeddings never download weights at runtime in `strict` mode.** `LocalEmbeddingProvider` throws in its constructor without `HF_CACHE_DIR` and sets `allowRemoteModels = false` (`src/embeddings/local.ts`). `local.test.ts` pins both.
- **`CHUNK_SIZE` is silently capped at 512 when `EMBEDDING_PROVIDER=local`.** `Xenova/bge-base-en-v1.5` hard-truncates at 512 tokens, so a larger configured value is capped automatically with a startup warning. Don't route around the cap — chunks above it were previously embedded with invisible retrieval-quality loss.
- **Tests:** `pnpm --filter @rag/rag test -- <name>`. Other packages resolve this one through `dist/`, so run `pnpm --filter @rag/rag build` before testing a dependent package (see the root `pnpm test:fresh` note).

## Adding a new embedding provider

1. Implement `EmbeddingProvider` in `packages/rag/src/embeddings/<name>.ts`.
2. Register it in `packages/rag/src/embeddings/factory.ts`.
3. Document the model + dimensions in `env.example` and `docs/architecture/ARCHITECTURE.md`.
