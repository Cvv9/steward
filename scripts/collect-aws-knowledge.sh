#!/usr/bin/env bash
set -euo pipefail

if [ "${PROJECT_INTELLIGENCE_CLOUD_PROVIDER:-none}" != "aws" ] || [ -z "${PROJECT_INTELLIGENCE_URL:-}" ] || [ -z "${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN:-${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}" ] || [ -z "${AWS_REGION:-}" ]; then
  printf '%s\n' "aws knowledge collector: not configured (disabled)"
  exit 0
fi
PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN="${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN:-${PROJECT_INTELLIGENCE_INGEST_TOKEN:-}}"

command -v aws >/dev/null
command -v curl >/dev/null
command -v jq >/dev/null

captured_at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
account="$(aws sts get-caller-identity --query Account --output text)"
instances="$(aws lightsail get-instances --region "$AWS_REGION" --output json | jq '[.instances[] | {id:("lightsail-instance-"+.name),type:"aws-lightsail-instance",name:.name,attributes:{arn:.arn,region:.location.regionName,availabilityZone:.location.availabilityZone,bundleId:.bundleId,blueprintId:.blueprintId,state:.state.name,publicIpAddress:(.publicIpAddress//""),privateIpAddress:(.privateIpAddress//"")},sourceRef:.arn}]')"
static_ips="$(aws lightsail get-static-ips --region "$AWS_REGION" --output json | jq '[.staticIps[] | {id:("lightsail-static-ip-"+.name),type:"aws-static-ip",name:.name,attributes:{arn:.arn,ipAddress:.ipAddress,isAttached:.isAttached,attachedTo:(.attachedTo//"")},relationships:(if .attachedTo then [{type:"attached-to",target:.attachedTo}] else [] end),sourceRef:.arn}]')"
alarms="$(aws lightsail get-alarms --region "$AWS_REGION" --output json | jq '[.alarms[] | {id:("lightsail-alarm-"+.name),type:"aws-monitoring-alarm",name:.name,attributes:{arn:.arn,state:.state,metricName:.metricName,comparisonOperator:.comparisonOperator,threshold:.threshold,monitoredResourceName:.monitoredResourceInfo.resourceName},relationships:[{type:"monitors",target:.monitoredResourceInfo.resourceName}],sourceRef:.arn}]')"
facts="$(jq -n --argjson instances "$instances" --argjson ips "$static_ips" --argjson alarms "$alarms" '$instances+$ips+$alarms')"
payload="$(jq -n --arg capturedAt "$captured_at" --arg account "$account" --arg region "$AWS_REGION" --argjson facts "$facts" '{kind:"cloud-inventory",environment:"production",producer:"aws-cli-readonly-connector",sourceUrl:("arn:aws:lightsail:"+$region+":"+$account),capturedAt:$capturedAt,ttlSeconds:3600,metadata:{provider:"aws",accountId:$account,region:$region,resourceCount:($facts|length)},facts:$facts,documents:[]}')"
curl --fail --silent --show-error --retry 6 --retry-all-errors --retry-delay 10 --connect-timeout 10 --max-time 60 \
  -H "Authorization: Bearer ${PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN}" -H "Content-Type: application/json" \
  --data-binary "$payload" "${PROJECT_INTELLIGENCE_URL%/}/v1/sources/aws-cloud/snapshots" >/dev/null
