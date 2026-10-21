#!/usr/bin/env bash
set -euo pipefail

if [ "${PROJECT_INTELLIGENCE_CLOUD_PROVIDER:-none}" != "azure" ] || [ -z "${PROJECT_INTELLIGENCE_URL:-}" ] || [ -z "${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN:-${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}" ] || [ -z "${AZURE_SUBSCRIPTION_ID:-}" ]; then
  printf '%s\n' "azure knowledge collector: not configured (disabled)"
  exit 0
fi
PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN="${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN:-${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}"

command -v curl >/dev/null
command -v jq >/dev/null

# Inventories can exceed the OS per-argument limit. Keep resource data in
# private scratch files throughout pagination and upload rather than argv.
umask 077
task_dir="$(mktemp -d)"
trap 'rm -rf -- "$task_dir"' EXIT
: > "$task_dir/facts.jsonl"
metadata='http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F'
access_token="$(curl --fail --silent --show-error --noproxy '*' -H Metadata:true "$metadata" | jq -r .access_token)"
next_link="https://management.azure.com/subscriptions/${AZURE_SUBSCRIPTION_ID}/resources?api-version=2021-04-01"
while [ -n "$next_link" ]; do
  curl --fail --silent --show-error -H "Authorization: Bearer ${access_token}" "$next_link" > "$task_dir/page.json"
  jq -c '.value[] | {id:("azure-resource-"+(.id|ascii_downcase|gsub("[^a-z0-9._-]";"-"))),type:"azure-resource",name:.name,attributes:{resourceId:.id,resourceType:.type,location:.location,resourceGroup:(.id|split("/")[4]),kind:(.kind//"")},sourceRef:.id}' "$task_dir/page.json" >> "$task_dir/facts.jsonl"
  next_link="$(jq -r '.nextLink // empty' "$task_dir/page.json")"
done
captured_at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
jq -s --arg capturedAt "$captured_at" --arg subscription "$AZURE_SUBSCRIPTION_ID" '. as $facts | {kind:"cloud-inventory",environment:"production",producer:"azure-managed-identity-connector",sourceUrl:("/subscriptions/"+$subscription),capturedAt:$capturedAt,ttlSeconds:3600,metadata:{provider:"azure",subscriptionId:$subscription,resourceCount:($facts|length)},facts:$facts,documents:[]}' "$task_dir/facts.jsonl" > "$task_dir/payload.json"
curl --fail --silent --show-error --retry 6 --retry-all-errors --retry-delay 10 --connect-timeout 10 --max-time 60 \
  -H "Authorization: Bearer ${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN}" -H "Content-Type: application/json" \
  --data-binary "@$task_dir/payload.json" "${PROJECT_INTELLIGENCE_URL%/}/v1/sources/azure-cloud/snapshots" >/dev/null
