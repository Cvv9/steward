#!/usr/bin/env bash
set -euo pipefail

if [ "${PROJECT_INTELLIGENCE_CLOUD_PROVIDER:-none}" != "gcp" ] || [ -z "${PROJECT_INTELLIGENCE_URL:-}" ] || [ -z "${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN:-${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}" ] || [ -z "${GCP_PROJECT_IDS:-}" ]; then
  printf '%s\n' "gcp knowledge collector: not configured (disabled)"
  exit 0
fi
PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN="${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN:-${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}"

command -v gcloud >/dev/null
command -v curl >/dev/null
command -v jq >/dev/null

if [ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
  gcloud auth activate-service-account --key-file "$GOOGLE_APPLICATION_CREDENTIALS" --quiet >/dev/null
fi

facts='[]'
errors='[]'
IFS=',' read -r -a projects <<< "$GCP_PROJECT_IDS"
for project in "${projects[@]}"; do
  project="$(printf '%s' "$project" | xargs)"
  [ -n "$project" ] || continue
  facts="$(jq -n --argjson prior "$facts" --arg project "$project" '$prior + [{id:("gcp-project-"+$project),type:"gcp-project",name:$project,attributes:{projectId:$project},sourceRef:("//cloudresourcemanager.googleapis.com/projects/"+$project)}]')"
  if ! enabled_apis="$(gcloud services list --enabled --project "$project" --format='value(config.name)' 2>/dev/null)"; then
    errors="$(jq -n --argjson prior "$errors" --arg project "$project" '$prior+[{project:$project,service:"service-usage"}]')"
    continue
  fi
  if ! grep -qx 'compute.googleapis.com' <<< "$enabled_apis"; then :
  elif output="$(gcloud compute instances list --project "$project" --format=json 2>/dev/null)"; then
    rows="$(printf '%s' "$output" | jq --arg project "$project" '[.[] | {id:("gcp-instance-"+$project+"-"+.name),type:"gcp-compute-instance",name:.name,attributes:{projectId:$project,zone:(.zone|split("/")|last),status:.status,machineType:(.machineType|split("/")|last),internalIp:(.networkInterfaces[0].networkIP//""),externalIp:(.networkInterfaces[0].accessConfigs[0].natIP//"")},relationships:[{type:"belongs-to",target:("gcp-project-"+$project)}],sourceRef:.selfLink}]')"
    facts="$(jq -n --argjson a "$facts" --argjson b "$rows" '$a+$b')"
  else errors="$(jq -n --argjson prior "$errors" --arg project "$project" '$prior+[{project:$project,service:"compute"}]')"; fi
  if ! grep -qx 'run.googleapis.com' <<< "$enabled_apis"; then :
  elif output="$(gcloud run services list --project "$project" --platform managed --format=json 2>/dev/null)"; then
    rows="$(printf '%s' "$output" | jq --arg project "$project" '[.[] | {id:("gcp-cloud-run-"+$project+"-"+.metadata.name),type:"gcp-cloud-run-service",name:.metadata.name,attributes:{projectId:$project,region:(.metadata.labels["cloud.googleapis.com/location"]//""),url:(.status.url//""),latestRevision:(.status.latestReadyRevisionName//"")},relationships:[{type:"belongs-to",target:("gcp-project-"+$project)}],sourceRef:(.metadata.selfLink//"")}]')"
    facts="$(jq -n --argjson a "$facts" --argjson b "$rows" '$a+$b')"
  else errors="$(jq -n --argjson prior "$errors" --arg project "$project" '$prior+[{project:$project,service:"cloud-run"}]')"; fi
  if ! grep -qx 'sqladmin.googleapis.com' <<< "$enabled_apis"; then :
  elif output="$(gcloud sql instances list --project "$project" --format=json 2>/dev/null)"; then
    rows="$(printf '%s' "$output" | jq --arg project "$project" '[.[] | {id:("gcp-cloud-sql-"+$project+"-"+.name),type:"gcp-cloud-sql-instance",name:.name,attributes:{projectId:$project,region:(.region//""),databaseVersion:(.databaseVersion//""),state:(.state//""),tier:(.settings.tier//"")},relationships:[{type:"belongs-to",target:("gcp-project-"+$project)}],sourceRef:(.selfLink//"")}]')"
    facts="$(jq -n --argjson a "$facts" --argjson b "$rows" '$a+$b')"
  else errors="$(jq -n --argjson prior "$errors" --arg project "$project" '$prior+[{project:$project,service:"cloud-sql"}]')"; fi
done

captured_at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
payload="$(jq -n --arg capturedAt "$captured_at" --argjson facts "$facts" --argjson errors "$errors" '{kind:"cloud-inventory",environment:"production",producer:"gcp-read-only-inventory-connector",sourceUrl:"//cloudresourcemanager.googleapis.com",capturedAt:$capturedAt,ttlSeconds:3600,complete:($errors|length==0),metadata:{provider:"gcp",projectCount:([$facts[]|select(.type=="gcp-project")]|length),resourceCount:($facts|length),collectionErrors:$errors},facts:$facts,documents:[]}')"
curl --fail --silent --show-error --retry 6 --retry-all-errors --retry-delay 10 --connect-timeout 10 --max-time 90 \
  -H "Authorization: Bearer ${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN}" -H "Content-Type: application/json" \
  --data-binary "$payload" "${PROJECT_INTELLIGENCE_URL%/}/v1/sources/gcp-cloud/snapshots" >/dev/null
