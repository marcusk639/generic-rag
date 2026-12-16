#!/usr/bin/env bash
#
# Local end-to-end smoke test for POST /ask/stream (and /ask) against a real
# generator. Defaults to Azure OpenAI for both embeddings and generation
# (GENERATION_MODEL=gpt-5.4-mini), matching env.example; set EMBEDDING_PROVIDER
# / GENERATION_PROVIDER to use gemini, openai, claude or local instead.
#
# Usage (Azure OpenAI, api-key mode):
#   AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com \
#   AZURE_OPENAI_EMBEDDING_DEPLOYMENT=<deployment> AZURE_OPENAI_REGION=eastus2 \
#   AZURE_OPENAI_DEPLOYMENT_TYPE=standard \
#   AZURE_OPENAI_API_KEY=your-key EGRESS_ALLOWED_HOSTS=<resource>.openai.azure.com \
#   bash scripts/local-ask-stream-test.sh
#
# Usage (Gemini):
#   EMBEDDING_PROVIDER=gemini GENERATION_PROVIDER=gemini GEMINI_API_KEY=your-key \
#   EGRESS_ALLOWED_HOSTS=generativelanguage.googleapis.com \
#   bash scripts/local-ask-stream-test.sh
#
# With AZURE_OPENAI_AUTH=managed-identity no Azure key is needed (the process
# must run with a workload identity). EGRESS_ALLOWED_HOSTS must list every
# hosted provider's host, or each embed/generate call is blocked.
#
# Prereqs: `pnpm docker:up` (rag-postgres + rag-parser healthy). The script
# boots the API in-process on port 3000, waits for /health, fires one streaming
# and one non-streaming request, prints the raw responses, then shuts the API
# down. Keys are read from the environment only — never written to .env or
# committed.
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

# --- Config (shell env; the app does not read .env) ---
export DATABASE_URL="${DATABASE_URL:-postgres://rag:rag@localhost:5432/rag}"
export PARSER_URL="${PARSER_URL:-http://localhost:8000}"
export API_PORT="${API_PORT:-3000}"
export AUTH_PROVIDER="${AUTH_PROVIDER:-composite}"
export API_TOKENS="${API_TOKENS:-dev-token-change-me}"
# The embedding provider must match the one the corpus was embedded with.
export EMBEDDING_PROVIDER="${EMBEDDING_PROVIDER:-azure-openai}"
export EMBEDDING_DIMENSIONS="${EMBEDDING_DIMENSIONS:-768}"
export GENERATION_PROVIDER="${GENERATION_PROVIDER:-azure-openai}"
# The API version defaults to env.example's. AZURE_OPENAI_DEPLOYMENT_TYPE has
# no default: it attests where Azure processes the data, so it is required.
export AZURE_OPENAI_API_VERSION="${AZURE_OPENAI_API_VERSION:-2024-10-21}"
AZURE_MI=0
if [ "${AZURE_OPENAI_AUTH:-api-key}" = "managed-identity" ]; then AZURE_MI=1; fi

# Embedding credentials. Other providers use loadConfig's per-provider default
# model unless EMBEDDING_MODEL is set.
case "$EMBEDDING_PROVIDER" in
  azure-openai)
    require AZURE_OPENAI_ENDPOINT AZURE_OPENAI_EMBEDDING_DEPLOYMENT \
      AZURE_OPENAI_REGION AZURE_OPENAI_DEPLOYMENT_TYPE
    if [ "$AZURE_MI" = 0 ]; then require AZURE_OPENAI_API_KEY; fi
    ;;
  gemini)
    export EMBEDDING_MODEL="${EMBEDDING_MODEL:-gemini-embedding-001}"
    require GEMINI_API_KEY
    ;;
  openai) require OPENAI_API_KEY ;;
  local) ;;
  *)
    echo "ERROR: unknown EMBEDDING_PROVIDER '${EMBEDDING_PROVIDER}'." >&2
    exit 1
    ;;
esac

# Generation credentials. Generation inherits the embedding key only when both
# name the same vendor (packages/core/src/generation-credentials.ts), so a
# gemini generator is handed GEMINI_API_KEY explicitly. azure-openai uses
# AZURE_OPENAI_API_KEY, or the managed identity (with no key set).
case "$GENERATION_PROVIDER" in
  azure-openai)
    export GENERATION_MODEL="${GENERATION_MODEL:-gpt-5.4-mini}"
    require AZURE_OPENAI_ENDPOINT
    if [ "$AZURE_MI" = 0 ]; then require AZURE_OPENAI_API_KEY; fi
    ;;
  gemini)
    export GENERATION_MODEL="${GENERATION_MODEL:-gemini-2.5-flash}"
    if [ -z "${GENERATION_API_KEY:-}" ]; then
      require GEMINI_API_KEY
      export GENERATION_API_KEY="${GEMINI_API_KEY:-}"
    fi
    ;;
  claude)
    export GENERATION_MODEL="${GENERATION_MODEL:-claude-opus-5}"
    require GENERATION_API_KEY
    ;;
  openai)
    require GENERATION_MODEL
    if [ -z "${GENERATION_BASE_URL:-}" ] && [ -z "${GENERATION_API_KEY:-}" ]; then
      require OPENAI_API_KEY
      export GENERATION_API_KEY="${OPENAI_API_KEY:-}"
    fi
    ;;
  *)
    echo "ERROR: unknown GENERATION_PROVIDER '${GENERATION_PROVIDER}'." >&2
    exit 1
    ;;
esac

if [ "${#MISSING[@]}" -gt 0 ]; then
  # De-duplicate (AZURE_OPENAI_ENDPOINT can be required twice).
  missing_list="$(printf '%s\n' "${MISSING[@]}" | sort -u | tr '\n' ' ')"
  echo "ERROR: missing for EMBEDDING_PROVIDER=${EMBEDDING_PROVIDER}," \
    "GENERATION_PROVIDER=${GENERATION_PROVIDER}: ${missing_list}" >&2
  case " ${missing_list}" in
    *" AZURE_OPENAI_DEPLOYMENT_TYPE "*)
      echo "AZURE_OPENAI_DEPLOYMENT_TYPE (standard | datazone-us | global) attests" \
        "where Azure processes the data; set it to match the deployment." >&2
      ;;
  esac
  echo "See the usage notes at the top of scripts/local-ask-stream-test.sh." >&2
  exit 1
fi

if [ -z "${EGRESS_ALLOWED_HOSTS:-}" ] && { [ "$EMBEDDING_PROVIDER" != "local" ] ||
  [ -z "${GENERATION_BASE_URL:-}" ]; }; then
  echo "WARNING: EGRESS_ALLOWED_HOSTS is empty; hosted embedding/generation" \
    "calls will be blocked." >&2
fi

BASE="http://localhost:${API_PORT}"
TOKEN="${API_TOKENS%%,*}" # first token if comma-separated

echo "==> Booting API on ${BASE} (embedding: ${EMBEDDING_PROVIDER}, generation: ${GENERATION_PROVIDER}/${GENERATION_MODEL})"
pnpm --filter @rag/api exec tsx src/main.ts >/tmp/rag-api-local.log 2>&1 &
API_PID=$!
trap 'kill "$API_PID" 2>/dev/null || true' EXIT

echo "==> Waiting for /health ..."
for i in $(seq 1 40); do
  if curl -fsS "${BASE}/health" >/dev/null 2>&1; then
    echo "    API is up."
    break
  fi
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "ERROR: API process exited early. Last log lines:" >&2
    tail -30 /tmp/rag-api-local.log >&2
    exit 1
  fi
  sleep 1
done

QUESTION='How do you do point-in-time recovery with PostgreSQL backups?'

echo ""
echo "==> POST /ask/stream (SSE, raw frames):"
echo "-------------------------------------------------------------"
curl -N -sS -X POST "${BASE}/ask/stream" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"question\": \"${QUESTION}\"}"
echo ""
echo "-------------------------------------------------------------"

echo ""
echo "==> POST /ask (non-streaming JSON, for comparison):"
echo "-------------------------------------------------------------"
curl -sS -X POST "${BASE}/ask" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"question\": \"${QUESTION}\"}" | head -c 2000
echo ""
echo "-------------------------------------------------------------"
echo ""
echo "==> Done. API log: /tmp/rag-api-local.log"
