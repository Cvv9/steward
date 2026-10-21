#!/usr/bin/env bash
set -euo pipefail

: "${PROJECT_INTELLIGENCE_URL:?required}"
: "${PROJECT_INTELLIGENCE_RUNTIME_INGEST_TOKEN:=${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}"
: "${PROJECT_INTELLIGENCE_RUNTIME_INGEST_TOKEN:?required}"
: "${PROJECT_INTELLIGENCE_SOURCE_ID:?required}"
[[ "$PROJECT_INTELLIGENCE_RUNTIME_INGEST_TOKEN" =~ ^[A-Za-z0-9_-]+$ ]] || { echo 'Unsupported ingest token encoding' >&2; exit 2; }

command -v curl >/dev/null
command -v jq >/dev/null
command -v docker >/dev/null

captured_at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
containers='[]'
container_ids_text="$(docker ps -aq)"
container_ids=()
if [ -n "$container_ids_text" ]; then
  mapfile -t container_ids <<< "$container_ids_text"
fi
if [ "${#container_ids[@]}" -gt 0 ]; then
  containers="$(docker inspect "${container_ids[@]}" | jq '[.[] | {
    id: ("container-" + (.Id[0:12])),
    type: "runtime-container",
    name: (.Name | ltrimstr("/")),
    attributes: {
      image: .Config.Image,
      imageId: .Image,
      status: .State.Status,
      health: (.State.Health.Status // "not-configured"),
      startedAt: (.State.StartedAt // ""),
      restartCount: .RestartCount,
      composeProject: (.Config.Labels["com.docker.compose.project"] // ""),
      composeService: (.Config.Labels["com.docker.compose.service"] // ""),
      networks: (.NetworkSettings.Networks | keys),
      mountDestinations: ([.Mounts[].Destination] | sort),
      exposedPorts: ((.NetworkSettings.Ports // {}) | keys)
    },
    relationships: [{type:"runs-on", target:$source}],
    sourceRef: $source
  }]' --arg source "$PROJECT_INTELLIGENCE_SOURCE_ID")"
fi

memory_bytes="$(awk '/MemTotal/ {print $2 * 1024}' /proc/meminfo)"
disk_json="$(df -B1 --output=size,used,avail,pcent / | tail -n 1 | awk '{printf "{\"sizeBytes\":%s,\"usedBytes\":%s,\"availableBytes\":%s,\"usedPercent\":\"%s\"}", $1,$2,$3,$4}')"
node_fact="$(jq -n \
  --arg id "node-${PROJECT_INTELLIGENCE_SOURCE_ID}" \
  --arg name "$(hostname)" \
  --arg os "$(. /etc/os-release; printf '%s %s' "${NAME:-Linux}" "${VERSION_ID:-unknown}")" \
  --arg kernel "$(uname -r)" \
  --arg architecture "$(uname -m)" \
  --argjson cpu "$(nproc)" \
  --argjson memory "$memory_bytes" \
  --argjson uptime "$(cut -d. -f1 /proc/uptime)" \
  --argjson disk "$disk_json" \
  '{id:$id,type:"runtime-node",name:$name,attributes:{operatingSystem:$os,kernel:$kernel,architecture:$architecture,cpuCount:$cpu,memoryBytes:$memory,uptimeSeconds:$uptime,rootDisk:$disk},sourceRef:$id}')"

payload="$(printf '%s' "$containers" | jq \
  --arg capturedAt "$captured_at" \
  --arg environment "${PROJECT_INTELLIGENCE_ENVIRONMENT:-production}" \
  --arg producer "runtime-collector@$(hostname)" \
  --arg sourceUrl "${PROJECT_INTELLIGENCE_SOURCE_URL:-}" \
  --argjson node "$node_fact" \
  '{kind:"runtime-deployment",environment:$environment,producer:$producer,sourceUrl:$sourceUrl,capturedAt:$capturedAt,ttlSeconds:900,metadata:{collectorVersion:3,containerCount:(.|length)},facts:([$node]+.),documents:[]}')"

curl --fail --silent --show-error \
  --config /dev/fd/3 \
  --retry 6 --retry-all-errors --retry-delay 10 \
  --connect-timeout 10 --max-time 60 \
  -H "Content-Type: application/json" \
  --data-binary @- \
  "${PROJECT_INTELLIGENCE_URL%/}/v1/sources/${PROJECT_INTELLIGENCE_SOURCE_ID}/snapshots" \
  3<<< "header = \"Authorization: Bearer ${PROJECT_INTELLIGENCE_RUNTIME_INGEST_TOKEN}\"" \
  <<< "$payload" >/dev/null
