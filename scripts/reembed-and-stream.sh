#!/usr/bin/env bash
#
# Item #2 then #3: re-embed the corpus with the embedding provider that
# EMBEDDING_PROVIDER selects (default azure-openai), then run the streaming
# /ask/stream smoke test (scripts/local-ask-stream-test.sh) against the
# generator GENERATION_PROVIDER selects (default azure-openai, gpt-5.4-mini).
#
# Usage (Azure OpenAI defaults, api-key mode):
#   AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com \
#   AZURE_OPENAI_EMBEDDING_DEPLOYMENT=<deployment> AZURE_OPENAI_REGION=eastus2 \
#   AZURE_OPENAI_DEPLOYMENT_TYPE=standard \
#   AZURE_OPENAI_API_KEY=your-key EGRESS_ALLOWED_HOSTS=<resource>.openai.azure.com \
#   bash scripts/reembed-and-stream.sh
#
# Usage (Gemini):
#   EMBEDDING_PROVIDER=gemini GENERATION_PROVIDER=gemini GEMINI_API_KEY=your-key \
#   EGRESS_ALLOWED_HOSTS=generativelanguage.googleapis.com \
#   bash scripts/reembed-and-stream.sh
#
# Re-embedding needs the credentials of whichever provider EMBEDDING_PROVIDER
# selects (the AZURE_OPENAI_* variables — see
# docs/operations/AZURE-OPENAI-EMBEDDINGS.md — GEMINI_API_KEY or
# OPENAI_API_KEY), and EGRESS_ALLOWED_HOSTS must list that provider's host (an
# empty list blocks every hosted call). Step 3 needs the generator's
# credentials too: azure-openai uses AZURE_OPENAI_API_KEY, or
# AZURE_OPENAI_AUTH=managed-identity with no key set; a gemini
# generator is handed GEMINI_API_KEY as GENERATION_API_KEY (unless that is
# already set) because generation only inherits the embedding key when both
# name the same vendor. Both are checked before the re-embed starts.
#
# Dev only: step 3's API runs from apps/api (local-ask-stream-test.sh), where
# the strict compliance paths do not resolve, so it cannot pass under
# COMPLIANCE_MODE=strict. Use scripts/reembed-chunks.ts on its own there.
#
# Run from anywhere: the script cds to the repo root, and the re-embed runs
# there because strict path checks resolve against the working directory.
#
# Prereqs: `pnpm docker:up` (rag-postgres + rag-parser healthy). Credentials
# are read from the environment only — never written to .env or committed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Collects the names of unset/empty variables into MISSING.
MISSING=()
require() {
  local name
  for name in "$@"; do
    if [ -z "${!name:-}" ]; then MISSING+=("$name"); fi
  done
}

# Embedding config so the re-embed and the API agree on provider/model/dims.
export EMBEDDING_PROVIDER="${EMBEDDING_PROVIDER:-azure-openai}"
export GENERATION_PROVIDER="${GENERATION_PROVIDER:-azure-openai}"
# The API version defaults to env.example's. AZURE_OPENAI_DEPLOYMENT_TYPE has
# no default: it attests where Azure processes the data, so it is required.
export AZURE_OPENAI_API_VERSION="${AZURE_OPENAI_API_VERSION:-2024-10-21}"
AZURE_MI=0
if [ "${AZURE_OPENAI_AUTH:-api-key}" = "managed-identity" ]; then AZURE_MI=1; fi

# Export the per-provider default model (same values as loadConfig's
# defaultEmbeddingModel) so step 3's API boots with the model step 2 wrote.
case "$EMBEDDING_PROVIDER" in
  azure-openai)
    default_model="text-embedding-3-large"
    require AZURE_OPENAI_ENDPOINT AZURE_OPENAI_EMBEDDING_DEPLOYMENT \
      AZURE_OPENAI_REGION AZURE_OPENAI_DEPLOYMENT_TYPE
    if [ "$AZURE_MI" = 0 ]; then require AZURE_OPENAI_API_KEY; fi
    ;;
  gemini)
    default_model="gemini-embedding-001"
    require GEMINI_API_KEY
    ;;
  openai)
    default_model="text-embedding-3-small"
    require OPENAI_API_KEY
    ;;
  local) default_model="Xenova/bge-base-en-v1.5" ;;
  *)
    echo "ERROR: unknown EMBEDDING_PROVIDER '${EMBEDDING_PROVIDER}'." >&2
    exit 1
    ;;
esac

# Fail before the (slow) re-embed if step 3's generator has no credentials.
# local-ask-stream-test.sh repeats these checks for the providers it supports.
case "$GENERATION_PROVIDER" in
  azure-openai)
    require AZURE_OPENAI_ENDPOINT
    if [ "$AZURE_MI" = 0 ]; then require AZURE_OPENAI_API_KEY; fi
    ;;
  gemini)
    if [ -z "${GENERATION_API_KEY:-}" ]; then require GEMINI_API_KEY; fi
    ;;
  *) ;;
esac

if [ "${#MISSING[@]}" -gt 0 ]; then
  missing_list="$(printf '%s\n' "${MISSING[@]}" | sort -u | tr '\n' ' ')"
  echo "ERROR: missing for EMBEDDING_PROVIDER=${EMBEDDING_PROVIDER}," \
    "GENERATION_PROVIDER=${GENERATION_PROVIDER}: ${missing_list}" >&2
  case " ${missing_list}" in
    *" AZURE_OPENAI_DEPLOYMENT_TYPE "*)
      echo "AZURE_OPENAI_DEPLOYMENT_TYPE (standard | datazone-us | global) attests" \
        "where Azure processes the data; set it to match the deployment." >&2
      ;;
  esac
  echo "See the usage notes at the top of scripts/reembed-and-stream.sh." >&2
  exit 1
fi

export EMBEDDING_MODEL="${EMBEDDING_MODEL:-$default_model}"
export EMBEDDING_DIMENSIONS="${EMBEDDING_DIMENSIONS:-768}"
export DATABASE_URL="${DATABASE_URL:-postgres://rag:rag@localhost:5432/rag}"
# loadConfig() validates the FULL config (incl. a non-empty API_TOKENS), even
# though the re-embed step itself never authenticates. Set it so the re-embed
# process passes validation; the stream step reuses the same value.
export API_TOKENS="${API_TOKENS:-dev-token-change-me}"

echo "==> [2] Re-embedding chunks with ${EMBEDDING_PROVIDER} (${EMBEDDING_MODEL}) ..."
# From the repo root (cwd set above), not `pnpm --filter @rag/scripts exec`,
# which would run in scripts/ and misresolve the strict compliance paths.
"$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/reembed-chunks.ts"

echo ""
echo "==> [3] Streaming /ask/stream smoke test (${GENERATION_PROVIDER}) ..."
# local-ask-stream-test.sh boots the API, fires /ask/stream + /ask, tears down,
# and hands a gemini generator GEMINI_API_KEY as GENERATION_API_KEY.
bash "$ROOT/scripts/local-ask-stream-test.sh"
