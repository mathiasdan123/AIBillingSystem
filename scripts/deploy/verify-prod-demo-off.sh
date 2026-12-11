#!/usr/bin/env bash
#
# Confirms from configuration alone that production does not offer the
# sample sign-in and is not running as the demo environment. Reads two
# settings from the production task definition and prints only the verdict.
# It sends nothing to production.
#
# Inputs (environment): ECS_CLUSTER, PROD_ECS_SERVICE
set -euo pipefail

: "${ECS_CLUSTER:?}" "${PROD_ECS_SERVICE:?}"
task_def=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$PROD_ECS_SERVICE" --output json | jq -r '.services[0].taskDefinition // empty')
[ -n "$task_def" ] || { echo "::error::The production service configuration could not be read."; exit 1; }

verdict=$(aws ecs describe-task-definition --task-definition "$task_def" --output json | jq -r '
  [.taskDefinition.containerDefinitions[].environment[]?
    | select(.name == "DEMO_LOGIN_ENABLED" or .name == "DEMO_ENVIRONMENT")
    | select((.value // "") | ascii_downcase | gsub("^\\s+|\\s+$"; "") == "true")
    | .name] | if length == 0 then "off" else "on: " + join(", ") end')
if [ "$verdict" != "off" ]; then
  echo "::error::Production configuration enables a demo-only switch. Stopping."
  exit 1
fi
echo "Production configuration: sample sign-in off, demo switch off."
