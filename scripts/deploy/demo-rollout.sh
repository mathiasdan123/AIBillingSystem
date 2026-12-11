#!/usr/bin/env bash
#
# Demo stage, step 2: roll the demo service onto the image this run built,
# wait for it to settle, and confirm that is what it runs.
#
# Inputs (environment): ECS_CLUSTER, DEMO_ECS_SERVICE, PROD_ECS_SERVICE, EXPECTED_DIGEST
set -euo pipefail

: "${ECS_CLUSTER:?}" "${DEMO_ECS_SERVICE:?}" "${PROD_ECS_SERVICE:?}" "${EXPECTED_DIGEST:?}"
if [ "$DEMO_ECS_SERVICE" = "$PROD_ECS_SERVICE" ]; then
  echo "::error::The demo service name is the production service name. Nothing was started."
  exit 1
fi

aws ecs update-service --cluster "$ECS_CLUSTER" --service "$DEMO_ECS_SERVICE" --force-new-deployment --output json \
  | jq -r '.service.serviceName'
aws ecs wait services-stable --cluster "$ECS_CLUSTER" --services "$DEMO_ECS_SERVICE"
EXPECTED_DIGEST="$EXPECTED_DIGEST" bash "$(dirname "$0")/verify-image.sh" service "$ECS_CLUSTER" "$DEMO_ECS_SERVICE"
