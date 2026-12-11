#!/usr/bin/env bash
#
# Demo stage, step 2: point the demo service at the pinned revision, wait
# for it to settle, and confirm that revision and digest are what it runs.
#
# Inputs (environment): ECS_CLUSTER, DEMO_ECS_SERVICE, DEMO_TASK_FAMILY,
#   PROD_ECS_SERVICE, DEMO_TASK_DEFINITION, EXPECTED_DIGEST
set -euo pipefail

: "${ECS_CLUSTER:?}" "${DEMO_ECS_SERVICE:?}" "${DEMO_TASK_FAMILY:?}" "${PROD_ECS_SERVICE:?}"
: "${DEMO_TASK_DEFINITION:?}" "${EXPECTED_DIGEST:?}"
if [ "$DEMO_ECS_SERVICE" = "$PROD_ECS_SERVICE" ]; then
  echo "::error::The demo service name is the production service name. Nothing was started."
  exit 1
fi
family=$(echo "$DEMO_TASK_DEFINITION" | sed -E 's#^.*:task-definition/([^:]+):[0-9]+$#\1#')
if [ "$family" != "$DEMO_TASK_FAMILY" ]; then
  echo "::error::The revision handed to the demo rollout is not in the demo family. Nothing was started."
  exit 1
fi

aws ecs update-service --cluster "$ECS_CLUSTER" --service "$DEMO_ECS_SERVICE" --task-definition "$DEMO_TASK_DEFINITION" --output json \
  | jq -r '.service.serviceName'
aws ecs wait services-stable --cluster "$ECS_CLUSTER" --services "$DEMO_ECS_SERVICE"

# A rollout that did not become healthy is rolled back by the service
# itself; "stable" then means "back on the old revision". Check.
now=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$DEMO_ECS_SERVICE" --output json | jq -r '.services[0].taskDefinition')
if [ "$now" != "$DEMO_TASK_DEFINITION" ]; then
  echo "::error::The demo service did not stay on the pinned revision."
  exit 1
fi
EXPECTED_DIGEST="$EXPECTED_DIGEST" bash "$(dirname "$0")/verify-image.sh" service "$ECS_CLUSTER" "$DEMO_ECS_SERVICE"
