#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"${script_dir}/collect-runtime-knowledge.sh"

case "${PROJECT_INTELLIGENCE_CLOUD_PROVIDER:-none}" in
  aws) "${script_dir}/collect-aws-knowledge.sh" ;;
  azure) "${script_dir}/collect-azure-knowledge.sh" ;;
  gcp) "${script_dir}/collect-gcp-knowledge.sh" ;;
  none|"") ;;
  *) printf 'Unsupported PROJECT_INTELLIGENCE_CLOUD_PROVIDER=%s\n' "$PROJECT_INTELLIGENCE_CLOUD_PROVIDER" >&2; exit 2 ;;
esac
