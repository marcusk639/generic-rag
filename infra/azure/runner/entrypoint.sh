#!/usr/bin/env bash
# rag-ci-runner entrypoint (D-43). One execution = one ephemeral runner = one
# workflow job. Registers with a GitHub App installation token (never a PAT):
#   GitHub App key -> JWT -> installation token -> runner registration token.
# The key and both tokens stay out of the log and out of the runner's
# environment; only the short-lived registration token reaches config.sh.
set -euo pipefail

fail() {
  echo "rag-ci-runner: $1" >&2
  exit 64
}

# Terraform sets the job-started hook (job-started.sh); without it any job
# could run here as the ci identity, so the runner does not start.
[[ "${ACTIONS_RUNNER_HOOK_JOB_STARTED:-}" == "/opt/rag-runner/job-started.sh" ]] ||
  fail "ACTIONS_RUNNER_HOOK_JOB_STARTED must be /opt/rag-runner/job-started.sh"

: "${GITHUB_APP_ID:?}" "${GITHUB_INSTALLATION_ID:?}" "${RUNNER_REPOSITORY:?}"
[[ -n "${GITHUB_APP_KEY:-}" ]] || fail "GITHUB_APP_KEY is not set"
[[ "$GITHUB_APP_ID" =~ ^[1-9][0-9]{0,19}$ ]] || fail "GITHUB_APP_ID must be a positive integer"
[[ "$GITHUB_INSTALLATION_ID" =~ ^[1-9][0-9]{0,19}$ ]] || fail "GITHUB_INSTALLATION_ID must be a positive integer"
[[ "$RUNNER_REPOSITORY" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] || fail "RUNNER_REPOSITORY must be <owner>/<name>"
labels="${RUNNER_LABELS:-rag-vnet}"
[[ "$labels" =~ ^[A-Za-z0-9._,-]{1,200}$ ]] || fail "RUNNER_LABELS must be comma-separated labels"

api="https://api.github.com"
server="https://github.com"

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# POST to the GitHub API with the bearer token on stdin (-H @-), not in argv.
github_post() {
  local token="$1" path="$2"
  printf 'Authorization: Bearer %s\n' "$token" |
    curl -fsS --retry 3 --max-time 30 -X POST \
      -H @- \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "$api$path"
}

key_file="$(mktemp)"
chmod 600 "$key_file"
trap 'rm -f "$key_file"' EXIT
printf '%s\n' "$GITHUB_APP_KEY" >"$key_file"
unset GITHUB_APP_KEY

# App JWT: issued 60 s in the past for clock skew, valid 9 minutes (GitHub's cap is 10).
now="$(date +%s)"
header="$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)"
payload="$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' "$((now - 60))" "$((now + 540))" "$GITHUB_APP_ID" | b64url)"
signature="$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -sign "$key_file" -binary | b64url)"
rm -f "$key_file"
jwt="$header.$payload.$signature"

installation_token="$(github_post "$jwt" "/app/installations/$GITHUB_INSTALLATION_ID/access_tokens" | jq -er .token)" ||
  fail "could not get an installation token (check the App id, installation id and key)"
unset jwt
registration_token="$(github_post "$installation_token" "/repos/$RUNNER_REPOSITORY/actions/runners/registration-token" | jq -er .token)" ||
  fail "could not get a runner registration token (the App needs Administration: read and write on $RUNNER_REPOSITORY)"
unset installation_token

./config.sh --unattended --ephemeral --disableupdate --replace \
  --url "$server/$RUNNER_REPOSITORY" \
  --token "$registration_token" \
  --labels "$labels" \
  --name "rag-vnet-$(hostname)" \
  --work _work
unset registration_token

exec ./run.sh
