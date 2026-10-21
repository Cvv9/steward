#!/usr/bin/env bash
# One-time bootstrap; Bash 3.2+ (including macOS), POSIX tools, and OpenSSL.
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
non_interactive=0
no_start=0
for arg in "$@"; do
  case "$arg" in
    --non-interactive) non_interactive=1 ;;
    --no-start) no_start=1 ;;
    -h|--help) printf '%s\n' 'Usage: scripts/setup.sh [--non-interactive] [--no-start]'; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done
fail() { printf 'Setup: %s\n' "$*" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || fail 'Install Docker Desktop (macOS) or Docker Engine (Linux).'
compose_version=$(docker compose version --short 2>/dev/null) || fail 'Install the Docker Compose v2 plugin.'
case "$compose_version" in v2.*|2.*|v[3-9].*|[3-9].*) ;; *) fail 'Docker Compose v2 or newer is required.' ;; esac
command -v openssl >/dev/null 2>&1 || fail 'Install openssl.'
importing_template=0
if [ ! -f .env ]; then
  cp .env.example .env
  importing_template=1
fi
chmod 600 .env
# Never source .env: dotenv content is data, not shell code. Single-line values
# may be unquoted or wrapped in matching quotes. Setup writes literal quotes.
file_value() {
  awk -v key="$1" 'index($0,key "=")==1 {v=substr($0,length(key)+2)} END {print v}' .env
}
get_value() {
  local key=$1 value
  if [ "$importing_template" -eq 1 ] && [ -n "${!key-}" ]; then
    printf '%s' "${!key}"
    return
  fi
  value=$(file_value "$key")
  case "$value" in \"*\") value=${value#\"}; value=${value%\"} ;; \'*\') value=${value#\'}; value=${value%\'} ;; esac
  [ -n "$value" ] || value=${!key-}
  printf '%s' "$value"
}
# Only fill blank/missing settings; persisted nonempty settings always win.
put_value() {
  local key=$1 value=$2 existing
  existing=$(file_value "$key")
  case "$existing" in "''"|'""') existing='' ;; esac
  # Only a freshly copied template may take supplied overrides. User .env
  # values, including advanced defaults, always remain untouched on reruns.
  if [ -n "$existing" ] && [ "$importing_template" -eq 0 ]; then return 0; fi
  case "$value" in *"'"*|*$'\n'*|*$'\r'*) fail "$key must be a single-line value without single quotes." ;; esac
  STEWARD_ENV_KEY=$key STEWARD_ENV_VALUE=$value awk '
    BEGIN {key=ENVIRON["STEWARD_ENV_KEY"]; value=ENVIRON["STEWARD_ENV_VALUE"]; q=sprintf("%c",39)}
    index($0,key "=")==1 {print key "=" q value q; found=1; next}
    {print} END {if (!found) print key "=" q value q}
  ' .env > .env.setup.tmp
  mv .env.setup.tmp .env
}
trap 'rm -f .env.setup.tmp config/project-registry.setup.tmp' EXIT
# Persist supplied advanced/optional values as well, without printing them.
while IFS= read -r key; do
  [ "$key" != STEWARD_MODEL ] || continue
  value=$(get_value "$key")
  [ -z "$value" ] || put_value "$key" "$value"
done < <(sed -n 's/^\([A-Z][A-Z0-9_]*\)=.*/\1/p' .env.example)
importing_template=0
ask() {
  local key=$1 label=$2 secret=${3:-0}
  VALUE=$(get_value "$key")
  if [ -z "$VALUE" ]; then
    [ "$non_interactive" -eq 0 ] || fail "$key is required in --non-interactive mode."
    if [ "$secret" -eq 1 ]; then
      printf '%s: ' "$label" >&2; IFS= read -r -s VALUE; printf '\n' >&2
    else
      printf '%s: ' "$label" >&2; IFS= read -r VALUE
    fi
  fi
  [ -n "$VALUE" ] || fail "$key is required."
}
provider=$(get_value STEWARD_PROVIDER)
if [ -z "$provider" ]; then
  if [ -n "$(get_value OPENAI_COMPATIBLE_BASE_URL)" ]; then provider=openai-compatible
  elif [ -n "$(get_value OPENROUTER_API_KEY)" ]; then provider=openrouter
  elif [ -n "$(get_value AZURE_OPENAI_ENDPOINT)" ]; then provider=azure-openai
  else ask STEWARD_PROVIDER 'Model provider (openrouter | openai-compatible | azure-openai)'; provider=$VALUE
  fi
fi
case "$provider" in openrouter|openai-compatible|azure-openai) ;; *) fail 'STEWARD_PROVIDER must be openrouter, openai-compatible, or azure-openai.' ;; esac
put_value STEWARD_PROVIDER "$provider"
case "$provider" in
  openrouter)
    ask OPENROUTER_API_KEY 'OpenRouter API key' 1; put_value OPENROUTER_API_KEY "$VALUE" ;;
  openai-compatible)
    ask OPENAI_COMPATIBLE_BASE_URL 'OpenAI-compatible base URL (including /v1)'; put_value OPENAI_COMPATIBLE_BASE_URL "$VALUE"
    ask OPENAI_COMPATIBLE_API_KEY 'OpenAI-compatible API key (use a placeholder for local servers without auth)' 1; put_value OPENAI_COMPATIBLE_API_KEY "$VALUE" ;;
  azure-openai)
    ask AZURE_OPENAI_ENDPOINT 'Azure OpenAI endpoint'; put_value AZURE_OPENAI_ENDPOINT "$VALUE"
    ask AZURE_OPENAI_API_KEY 'Azure OpenAI API key' 1; put_value AZURE_OPENAI_API_KEY "$VALUE" ;;
esac
ask STEWARD_MODEL 'Default model id (model name or deployment; provider prefix optional)'
model=$VALUE
case "$model" in "$provider"/*) ;; openrouter/*|openai-compatible/*|azure-openai/*) fail 'STEWARD_MODEL does not match STEWARD_PROVIDER.' ;; *) model="$provider/$model" ;; esac
# If a pre-existing model is unqualified, leave it untouched and explain the fix.
existing_model=$(file_value STEWARD_MODEL)
case "$existing_model" in ''|"''"|'""') put_value STEWARD_MODEL "$model" ;; *)
  case "$(get_value STEWARD_MODEL)" in "$provider"/*) ;; *) fail "Set existing STEWARD_MODEL to a qualified $provider/<model> id in .env." ;; esac ;;
esac
if [ "$provider" = openai-compatible ]; then
  put_value OPENAI_COMPATIBLE_MODELS "${model#openai-compatible/}"
elif [ "$provider" = azure-openai ]; then
  put_value DEFAULT_AZURE_OPENAI_DEPLOYMENT "${model#azure-openai/}"
  put_value AZURE_OPENAI_DEPLOYMENTS "${model#azure-openai/}"
else
  put_value DEFAULT_OPENROUTER_MODEL "${model#openrouter/}"
fi
ask GITHUB_TOKEN 'GitHub fine-grained token (read-only Contents, Issues, Pull requests, Actions)' 1
put_value GITHUB_TOKEN "$VALUE"
if [ ! -f config/project-registry.json ]; then
  ask STEWARD_REPOS 'Repositories to track (owner/name, comma-separated)'; repos=$VALUE
  printf '%s\n' "$repos" | tr ',' '\n' | while IFS= read -r repo || [ -n "$repo" ]; do
    repo=$(printf '%s' "$repo" | tr -d ' ')
    printf '%s\n' "$repo" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || exit 1
  done || fail 'STEWARD_REPOS must contain comma-separated owner/name identifiers.'
  printf '%s\n' "$repos" | awk -F, '{for(i=1;i<=NF;i++){id=tolower($i);gsub(/ /,"",id);gsub(/[^a-z0-9_-]/,"-",id);if(seen[id]++)exit 1}}' || fail 'Repository entries must have distinct project IDs; group collisions manually in the registry.'
  put_value STEWARD_REPOS "$repos"
  grep -Eq '"schemaVersion": *1' config/project-registry.example.json || fail 'Unsupported project registry example schema.'
  printf '%s\n' "$repos" | awk -F, '
    BEGIN {print "{\n  \"schemaVersion\": 1,\n  \"projects\": {"}
    {for(i=1;i<=NF;i++) {repo=$i; gsub(/ /,"",repo); id=tolower(repo); gsub(/[^a-z0-9_-]/,"-",id);
      if(i>1) print ",";
      printf "    \"%s\": {\"repos\": [\"%s\"], \"owner\": \"the operator\", \"kanbanProjectId\": null, \"riskTierDefault\": \"T2\", \"lifecycleDisabled\": false}",id,repo}}
    END {print "\n  }\n}"}
  ' > config/project-registry.setup.tmp
  mv config/project-registry.setup.tmp config/project-registry.json
  # This file contains repository names, not secrets; non-root containers read it.
  chmod 644 config/project-registry.json
fi
for key in HERMES_PASSWORD API_SERVER_KEY PROVIDER_GATEWAY_API_KEY STEWARD_CONTROL_API_TOKEN STEWARD_CONTROL_READ_TOKEN STEWARD_APPROVAL_API_TOKEN LEDGER_READ_TOKEN LEDGER_ADMIN_TOKEN PROJECT_INTELLIGENCE_READ_TOKEN PROJECT_INTELLIGENCE_ADMIN_TOKEN PROJECT_INTELLIGENCE_INGEST_TOKEN PROJECT_INTELLIGENCE_WEBHOOK_SECRET; do
  value=$(get_value "$key")
  [ -n "$value" ] || value=$(openssl rand -hex 32)
  put_value "$key" "$value"
done
# Source-scoped ingestion is independent of read/admin credentials.
put_value PROJECT_INTELLIGENCE_INGEST_SOURCES 'company-library,system-maps,aws-cloud,azure-cloud,gcp-cloud'
put_value PROJECT_INTELLIGENCE_TOKENS_JSON '[]'
# Compose otherwise gives inherited shell variables precedence over .env. Use
# the persisted values for this invocation too (notably the qualified model).
# Do not source dotenv or print any values.
while IFS= read -r key; do
  value=$(get_value "$key")
  export "$key=$value"
done < <(sed -n 's/^\([A-Z][A-Z0-9_]*\)=.*/\1/p' .env)
docker compose config -q
if [ "$no_start" -eq 1 ]; then
  printf '%s\n' 'Configuration ready; --no-start skipped image builds and startup.'
  exit 0
fi
docker info >/dev/null 2>&1 || fail 'Start Docker Desktop or the Docker daemon, then rerun setup.'
timeout=$(get_value STEWARD_SETUP_TIMEOUT); timeout=${timeout:-600}
case "$timeout" in ''|*[!0-9]*) fail 'STEWARD_SETUP_TIMEOUT must be seconds (an integer).' ;; esac
docker compose up -d --build
printf '%s\n' 'Waiting for services (model readiness is checked separately by doctor)...'
deadline=$((SECONDS + timeout))
while :; do
  pending=0
  ids=$(docker compose ps --all -q)
  [ -n "$ids" ] || fail 'No containers were created.'
  for id in $ids; do
    state=$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id")
    case "$state" in 'running healthy'|'running none') ;; *) pending=1 ;; esac
  done
  [ "$pending" -ne 0 ] || break
  [ "$SECONDS" -lt "$deadline" ] || fail 'Healthcheck timeout. Run ./scripts/doctor.sh and docker compose logs --tail=100 <service>.'
  sleep 3
done
printf '\nSteward is running.\nWorkspace: http://127.0.0.1:%s\nHermes:    http://127.0.0.1:%s\nAPI:       http://127.0.0.1:%s/integrations/steward/health\n' "$(get_value STEWARD_UI_PORT)" "$(get_value STEWARD_HERMES_PORT)" "$(get_value STEWARD_API_PORT)"
printf '%s\n' 'Log in with HERMES_PASSWORD from your private .env (dashboard username: admin).' 'The API uses STEWARD_CONTROL_API_TOKEN; approvals require the separate STEWARD_APPROVAL_API_TOKEN.' 'No secrets were printed. Run ./scripts/doctor.sh to inspect readiness.'
