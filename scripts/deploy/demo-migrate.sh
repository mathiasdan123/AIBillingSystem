#!/usr/bin/env bash
#
# Demo stage, step 1: the guarded schema push against the demo database.
#
# Nothing is started until every check below has passed. The checks read
# configuration only. They exist so that this step cannot start a schema
# push from anything but the demo task definition: the task's database
# comes from that definition's own secret, so "the right definition" is
# what decides "the right database". The task itself then runs
# `npm run db:push:demo`, whose first command is the application's own
# pre-migration check (it refuses a database that is not the demo's) and
# only then the push.
#
# Inputs (environment):
#   ECS_CLUSTER, DEMO_ECS_SERVICE, DEMO_TASK_FAMILY, DEMO_SECRET_PREFIX,
#   DEMO_EXECUTION_ROLE, DEMO_TASK_ROLE, PROD_ECS_SERVICE,
#   ECR_REPOSITORY, IMAGE_TAG, IMAGE_URI, EXPECTED_DIGEST, RUN_ID
set -euo pipefail

: "${ECS_CLUSTER:?}" "${DEMO_ECS_SERVICE:?}" "${DEMO_TASK_FAMILY:?}" "${DEMO_SECRET_PREFIX:?}"
: "${DEMO_EXECUTION_ROLE:?}" "${DEMO_TASK_ROLE:?}" "${PROD_ECS_SERVICE:?}"
: "${ECR_REPOSITORY:?}" "${IMAGE_TAG:?}" "${IMAGE_URI:?}" "${EXPECTED_DIGEST:?}" "${RUN_ID:?}"

refuse() {
  echo "::error title=Demo migration refused::$1"
  echo "Nothing was started."
  exit 1
}

if [ "$DEMO_ECS_SERVICE" = "$PROD_ECS_SERVICE" ]; then refuse "The demo service name is the production service name."; fi

services=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$DEMO_ECS_SERVICE" "$PROD_ECS_SERVICE" --output json)
demo=$(echo "$services" | jq -c --arg n "$DEMO_ECS_SERVICE" '[.services[] | select(.serviceName == $n and .status == "ACTIVE")]')
prod=$(echo "$services" | jq -c --arg n "$PROD_ECS_SERVICE" '[.services[] | select(.serviceName == $n)]')
[ "$(echo "$demo" | jq 'length')" = "1" ] || refuse "The demo service was not found."

task_def=$(echo "$demo" | jq -r '.[0].taskDefinition')
family=$(echo "$task_def" | sed -E 's#^.*:task-definition/([^:]+):[0-9]+$#\1#')
[ "$family" = "$DEMO_TASK_FAMILY" ] || refuse "The demo service does not run the demo task definition."
prod_family=$(echo "$prod" | jq -r '.[0].taskDefinition // ""' | sed -E 's#^.*:task-definition/([^:]+):[0-9]+$#\1#')
[ "$family" != "$prod_family" ] || refuse "The demo service runs the production task definition."

network=$(echo "$demo" | jq -c '.[0].networkConfiguration')
shared=$(jq -n --argjson d "$demo" --argjson p "$prod" \
  '[($d[0].networkConfiguration.awsvpcConfiguration.securityGroups // [])[] as $g
    | select((($p[0].networkConfiguration.awsvpcConfiguration.securityGroups) // []) | index($g))] | length')
[ "$shared" = "0" ] || refuse "The demo service shares a security group with the production service."
[ "$(echo "$network" | jq -r '.awsvpcConfiguration.securityGroups | length')" != "0" ] || refuse "The demo service has no security group."
[ "$(echo "$network" | jq -r '.awsvpcConfiguration.assignPublicIp // "DISABLED"')" = "DISABLED" ] || refuse "The demo service assigns public addresses."

definition=$(aws ecs describe-task-definition --task-definition "$task_def" --output json | jq -c '.taskDefinition')
[ "$(echo "$definition" | jq '.containerDefinitions | length')" = "1" ] || refuse "The demo task definition must have exactly one container."
container=$(echo "$definition" | jq -r '.containerDefinitions[0].name')
env_of() { echo "$definition" | jq -r --arg n "$1" '[.containerDefinitions[0].environment[]? | select(.name == $n) | .value][0] // ""'; }

[ "$(env_of DEMO_ENVIRONMENT)" = "true" ] || refuse "The demo task definition does not set DEMO_ENVIRONMENT=true."
[ -n "$(env_of DEMO_DATABASE_HOST)" ] || refuse "The demo task definition does not name its database host."
[ "$(echo "$definition" | jq -r '.containerDefinitions[0].image')" = "$IMAGE_URI" ] || refuse "The demo task definition does not use the image this run built."
[ "$(echo "$definition" | jq -r '.executionRoleArn // "" | sub("^.*:role/"; "")')" = "$DEMO_EXECUTION_ROLE" ] || refuse "The demo task definition does not use the demo execution role."
[ "$(echo "$definition" | jq -r '.taskRoleArn // "" | sub("^.*:role/"; "")')" = "$DEMO_TASK_ROLE" ] || refuse "The demo task definition does not use the demo task role."

# Every secret, the database URL first of all, must come from the demo's own prefix.
db_secret=$(echo "$definition" | jq -r '[.containerDefinitions[0].secrets[]? | select(.name == "DATABASE_URL") | .valueFrom][0] // ""')
[ -n "$db_secret" ] || refuse "The demo task definition has no DATABASE_URL secret."
foreign=$(echo "$definition" | jq -r --arg p ":secret:$DEMO_SECRET_PREFIX" \
  '[.containerDefinitions[0].secrets[]? | select(.valueFrom | contains($p) | not) | .name] | join(", ")')
[ -z "$foreign" ] || refuse "The demo task definition reads secrets from outside the demo prefix: $foreign."
plain_db=$(env_of DATABASE_URL)
[ -z "$plain_db" ] || refuse "The demo task definition sets DATABASE_URL as a plain variable."

EXPECTED_DIGEST="$EXPECTED_DIGEST" ECR_REPOSITORY="$ECR_REPOSITORY" IMAGE_TAG="$IMAGE_TAG" \
  bash "$(dirname "$0")/verify-image.sh" registry

echo "Checks passed. Starting the guarded schema push on $family ($container)."
overrides=$(jq -cn --arg name "$container" \
  '{containerOverrides:[{name:$name,command:["sh","-c","npm run db:push:demo -- --force"]}]}')
task_arn=$(aws ecs run-task \
  --cluster "$ECS_CLUSTER" \
  --launch-type FARGATE \
  --task-definition "$task_def" \
  --network-configuration "$network" \
  --overrides "$overrides" \
  --started-by "github-deploy-demo-migrate-$RUN_ID" \
  --output json | jq -r '.tasks[0].taskArn // empty')
[ -n "$task_arn" ] || { echo "::error::The demo migration task did not start."; exit 1; }
echo "Demo migration task: $task_arn"

aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$task_arn"
result=$(aws ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$task_arn" --output json)
exit_code=$(echo "$result" | jq -r '.tasks[0].containers[0].exitCode // "none"')
ran_digest=$(echo "$result" | jq -r '.tasks[0].containers[0].imageDigest // "<none>"')
echo "Demo migration exit code: $exit_code  reason: $(echo "$result" | jq -r '.tasks[0].stoppedReason // ""')"

if [ "$exit_code" != "0" ]; then
  echo "::error::The demo migration failed or was refused by its own check. The demo service was not rolled forward and production will not start."
  exit 1
fi
if [ "$ran_digest" != "$EXPECTED_DIGEST" ]; then
  echo "::error::The demo migration ran on an image other than the one this run verified. Stopping."
  exit 1
fi
echo "Demo schema push applied by the verified image."
