---
title: Strict compliance mode for coding agents
status: current
last_verified: 2026-12-28
answers: Every gate COMPLIANCE_MODE=strict enforces at startup, and what each one refuses.
---

# Strict compliance mode

Read this, and the annotations in `env.example` (the authoritative source), before changing any embedding, scanning, screening or generation env var.

`COMPLIANCE_MODE=strict` makes every safety layer mandatory, and each gate below is a hard failure, never a degraded mode. `client-data` is the deprecated name, still read as `strict` with a boot warning.

- **DPA on record.** A `docs/compliance/vendor-dpa-<vendor>.md` must exist (startup checks the file exists, not its content). `EGRESS_ALLOWED_HOSTS` stays blank unless a signed DPA covers each listed host; that rule is documented, not enforced.
- **Content scanning.** `CONTENT_SCAN_PROVIDER=none` is refused, and the worker refuses a scanner URL that isn't self-hosted.
- **Pattern sets.** `SENSITIVE_PATTERN_SETS` must be set explicitly on api, mcp and worker, so a changed default can't narrow detection.
- **Embeddings.** Only `local` or `azure-openai`.
  - `local` refuses runtime HuggingFace downloads, so weights are pre-warmed at image build (`scripts/warm-model.ts`). It needs `HF_CACHE_DIR` naming a durable path: `LocalEmbeddingProvider`'s **constructor** throws without it (`packages/rag/src/embeddings/local.ts`), so an empty-string compose override is as bad as unset.
  - `azure-openai` needs a passing vendor approval record, and every search/ask question is screened for sensitive data (`SENSITIVE_PATTERN_SETS`) before it is embedded. Documents are screened at ingestion. Setup: [AZURE-OPENAI-EMBEDDINGS.md](../operations/AZURE-OPENAI-EMBEDDINGS.md).
- **Generation.** `azure-openai` generation must pass the approval record's `generation` block. Any other provider with a `GENERATION_BASE_URL` on an Azure OpenAI host or an AI gateway host (`*.ai.gateway.azure.com`, `*.azure-api.net`, `*.azure-api.us`) is refused, so the record can't be bypassed. No provider routes generation through a gateway yet. Other hosted generation vendors are not refused: their host must be on `EGRESS_ALLOWED_HOSTS` and a `vendor-dpa-*.md` must exist, but which vendor the DPA covers is not checked.
- **Reranking.** Every hosted reranker is refused; `RERANK_PROVIDER` must be `none`.
- **Protected-term screen.** `SCREEN_PROVIDER=none` and `SCREEN_INGEST_MODE=report` are refused, and `protected-terms` with no active entries fails startup.
- **Sensitive-data policy.** Forced to `block` for generation and search, whatever `GENERATION_SENSITIVE_POLICY` says.
