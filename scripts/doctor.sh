#!/usr/bin/env bash
set +x
set -euo pipefail
cd "$(dirname "$0")/.."
command -v docker >/dev/null 2>&1 || { printf '%s\n' 'Docker is missing. Install Docker Desktop or Docker Engine + Compose v2.'; exit 1; }
[ -f .env ] || { printf '%s\n' 'Missing .env. Run ./scripts/setup.sh first.'; exit 1; }
docker compose version >/dev/null 2>&1 || { printf '%s\n' 'Install the Docker Compose v2 plugin.'; exit 1; }
docker info >/dev/null 2>&1 || { printf '%s\n' 'Docker is not running. Start Docker Desktop or the Docker daemon, then rerun doctor.'; exit 1; }
# Never print docker compose config: it contains interpolated secrets.
printf '%s\n' '=== Service health (including optional profiles) ==='
docker compose --profile public --profile telegram ps --all
printf '\n%s\n' '=== Configured services with no running container ==='
for service in $(docker compose --profile public --profile telegram config --services); do
  ids=$(docker compose --profile public --profile telegram ps --all -q "$service")
  if [ -z "$ids" ]; then printf '%-24s %s\n' "$service" 'not running (optional profiles may be disabled)'; fi
done
# Report booleans only. Treat quoted empty dotenv values as missing.
configured() {
  awk -v key="$1" 'index($0,key "=")==1 {v=substr($0,length(key)+2)} END {q=sprintf("%c",39); exit !(length(v)>0 && v!=q q && v!="\"\"")}' .env
}
integration() {
  local name=$1; shift
  local enabled=1 key
  for key in "$@"; do configured "$key" || enabled=0; done
  if [ "$enabled" -eq 1 ]; then printf '%-24s %s\n' "$name" 'configured (check profile/mode and connectivity)'
  else printf '%-24s %s\n' "$name" 'not configured (disabled)'; fi
}
printf '\n%s\n' '=== Optional integrations ==='
integration Buzz BUZZ_RELAY_URL BUZZ_STEWARD_BOT_PRIVATE_KEY BUZZ_STEWARD_CHANNEL_ID BUZZ_STEWARD_ALLOWED_PUBKEYS BUZZ_STEWARD_WORKFLOW_TOKEN
integration Telegram TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID TELEGRAM_ALLOWED_USER_IDS
integration Discord DISCORD_BOT_TOKEN DISCORD_GUILD_ID
integration BookStack BOOKSTACK_URL BOOKSTACK_TOKEN_ID BOOKSTACK_TOKEN_SECRET
integration 'Incident hub' INCIDENT_HUB_API_URL INCIDENT_HUB_API_TOKEN
integration 'Azure registry cleanup' AZURE_SUBSCRIPTION_ID AZURE_TENANT_ID STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS
integration 'GCP registry cleanup' GCP_WIF_PROVIDER GCP_CLEANUP_SERVICE_ACCOUNT_EMAIL GCP_WIF_AZURE_TOKEN_RESOURCE STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS
cloud_provider=$(awk 'index($0,"PROJECT_INTELLIGENCE_CLOUD_PROVIDER=")==1 {v=substr($0,index($0,"=")+1)} END {gsub(/[\047\042]/,"",v);print v}' .env)
case "$cloud_provider" in
  aws) integration 'AWS knowledge collector' PROJECT_INTELLIGENCE_URL PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN AWS_REGION ;;
  azure) integration 'Azure knowledge collector' PROJECT_INTELLIGENCE_URL PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN AZURE_SUBSCRIPTION_ID ;;
  gcp) integration 'GCP knowledge collector' PROJECT_INTELLIGENCE_URL PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN GCP_PROJECT_IDS ;;
  *) printf '%-24s %s\n' 'Cloud collectors' 'not configured (disabled)' ;;
esac
printf '\n%s\n' '=== Model readiness (no inference) ==='
docker compose exec -T provider-gateway node -e "fetch('http://127.0.0.1:8787/ready').then(async r=>{const b=await r.json();console.log(JSON.stringify(b,null,2));process.exitCode=r.ok?0:1}).catch(()=>{console.log('Gateway unavailable');process.exitCode=1})" || true
cat <<'EOF'

Common fixes:
- Docker unavailable: start Docker Desktop / the Docker daemon; check docker compose version.
- Missing config: rerun ./scripts/setup.sh; existing nonempty values are preserved.
- Unhealthy/restarting: docker compose logs --tail=100 <service> (review before sharing).
- Model not ready: check provider URL, model catalog, credential, and provider account credit.
  A compatible base URL must include /v1. localhost inside Docker is not the host;
  use host.docker.internal (mapped by Compose on Linux too).
- UI login loop on local HTTP: COOKIE_SECURE=0, TRUST_PROXY=0; recreate the containers.
- No repos: check config/project-registry.json; setup seeds the runtime registry on first boot.
  Later projects can be added in the UI; the knowledge catalog reads the source registry.
- Knowledge syncing: first clone/index can take time. Missing optional sources are not required.
- Port in use: edit STEWARD_UI_PORT / STEWARD_HERMES_PORT / STEWARD_API_PORT in .env.
- Telegram/Caddy absent: optional profiles are off; enable only after configuring credentials/domain.
- Resource pressure: allocate more Docker memory/disk and retry docker compose up -d --build.
- Do not run docker compose down -v unless you intend to DELETE all persisted data.
EOF
