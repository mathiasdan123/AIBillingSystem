#!/usr/bin/env bash
#
# Demo stage, step 1: pin the built image by digest in a new revision of
# the DEMO task definition, then run the guarded schema push on exactly
# that revision.
#
# Nothing is registered or started until every check below has passed. The
# checks read configuration only. They make sure this step can only act on
# the demo task definition: the task's database comes from that definition's
# own secret, so "the right definition" decides "the right database". The
# task then runs `npm run db:push:demo`, whose first command is the
# application's own pre-migration check (it refuses a database that is not
# the demo's) and only then the push.
#
# The image is fixed BEFORE the task starts: the revision registered here
# names the image as <candidate repository>@<digest>, so the task cannot
# pull anything else, whatever any tag points at.
#
# Inputs (environment):
#   ECS_CLUSTER, DEMO_ECS_SERVICE, DEMO_TASK_FAMILY, DEMO_SECRET_PREFIX,
#   DEMO_EXECUTION_ROLE, DEMO_TASK_ROLE, PROD_ECS_SERVICE,
#   CANDIDATE_ECR_REPOSITORY, CANDIDATE_IMAGE_REPOSITORY_URI,
#   EXPECTED_DIGEST, RUN_ID
# Output (GITHUB_OUTPUT): task_definition (the pinned demo revision)
set -euo pipefail

: "${ECS_CLUSTER:?}" "${DEMO_ECS_SERVICE:?}" "${DEMO_TASK_FAMILY:?}" "${DEMO_SECRET_PREFIX:?}"
: "${DEMO_EXECUTION_ROLE:?}" "${DEMO_TASK_ROLE:?}" "${PROD_ECS_SERVICE:?}"
: "${CANDIDATE_ECR_REPOSITORY:?}" "${CANDIDATE_IMAGE_REPOSITORY_URI:?}" "${EXPECTED_DIGEST:?}" "${RUN_ID:?}"
out="${GITHUB_OUTPUT:-/dev/null}"

refuse() {
  echo "::error title=Demo migration refused::$1"
  echo "Nothing was started."
  exit 1
}
family_of() { echo "$1" | sed -E 's#^.*:task-definition/([^:]+):[0-9]+$#\1#'; }

case "$EXPECTED_DIGEST" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) refuse "No built image digest was handed to this step." ;;
esac
if [ "$DEMO_ECS_SERVICE" = "$PROD_ECS_SERVICE" ]; then refuse "The demo service name is the production service name."; fi

services=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$DEMO_ECS_SERVICE" "$PROD_ECS_SERVICE" --output json)
demo=$(echo "$services" | jq -c --arg n "$DEMO_ECS_SERVICE" '[.services[] | select(.serviceName == $n and .status == "ACTIVE")]')
prod=$(echo "$services" | jq -c --arg n "$PROD_ECS_SERVICE" '[.services[] | select(.serviceName == $n)]')
[ "$(echo "$demo" | jq 'length')" = "1" ] || refuse "The demo service was not found."

current=$(echo "$demo" | jq -r '.[0].taskDefinition')
family=$(family_of "$current")
[ "$family" = "$DEMO_TASK_FAMILY" ] || refuse "The demo service does not run the demo task definition."
prod_family=$(family_of "$(echo "$prod" | jq -r '.[0].taskDefinition // ""')")
[ "$family" != "$prod_family" ] || refuse "The demo service runs the production task definition."

network=$(echo "$demo" | jq -c '.[0].networkConfiguration')
shared=$(jq -n --argjson d "$demo" --argjson p "$prod" \
  '[($d[0].networkConfiguration.awsvpcConfiguration.securityGroups // [])[] as $g
    | select((($p[0].networkConfiguration.awsvpcConfiguration.securityGroups) // []) | index($g))] | length')
[ "$shared" = "0" ] || refuse "The demo service shares a security group with the production service."
[ "$(echo "$network" | jq -r '.awsvpcConfiguration.securityGroups | length')" != "0" ] || refuse "The demo service has no security group."
[ "$(echo "$network" | jq -r '.awsvpcConfiguration.assignPublicIp // "DISABLED"')" = "DISABLED" ] || refuse "The demo service assigns public addresses."

definition=$(aws ecs describe-task-definition --task-definition "$current" --output json | jq -c '.taskDefinition')
[ "$(echo "$definition" | jq '.containerDefinitions | length')" = "1" ] || refuse "The demo task definition must have exactly one container."
container=$(echo "$definition" | jq -r '.containerDefinitions[0].name')
env_of() { echo "$definition" | jq -r --arg n "$1" '[.containerDefinitions[0].environment[]? | select(.name == $n) | .value][0] // ""'; }

[ "$(env_of DEMO_ENVIRONMENT)" = "true" ] || refuse "The demo task definition does not set DEMO_ENVIRONMENT=true."
[ -n "$(env_of DEMO_DATABASE_HOST)" ] || refuse "The demo task definition does not name its database host."
current_image=$(echo "$definition" | jq -r '.containerDefinitions[0].image')
case "$current_image" in
  "$CANDIDATE_IMAGE_REPOSITORY_URI"@sha256:* | "$CANDIDATE_IMAGE_REPOSITORY_URI":*) ;;
  *) refuse "The demo task definition does not take its image from the candidate repository." ;;
esac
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

# The image this run built must be in the candidate repository.
found=$(aws ecr describe-images --repository-name "$CANDIDATE_ECR_REPOSITORY" --image-ids "imageDigest=$EXPECTED_DIGEST" --output json 2>/dev/null \
  | jq -r '.imageDetails[0].imageDigest // empty' || true)
[ "$found" = "$EXPECTED_DIGEST" ] || refuse "The image this run built is not in the candidate repository."

# Pin: a new revision of the demo family, identical to the current one
# except that the image is named by digest.
pinned_image="${CANDIDATE_IMAGE_REPOSITORY_URI}@${EXPECTED_DIGEST}"
register_input=$(echo "$definition" | jq -c --arg image "$pinned_image" \
  'del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy, .deregisteredAt)
   | .containerDefinitions[0].image = $image')
pinned=$(aws ecs register-task-definition --cli-input-json "$register_input" --output json | jq -r '.taskDefinition.taskDefinitionArn // empty' || true)
[ -n "$pinned" ] || { echo "::error::The pinned demo task definition could not be registered. Nothing was started."; exit 1; }

# Read it back: demo family, pinned image, demo roles. Only this revision is used from here on.
check=$(aws ecs describe-task-definition --task-definition "$pinned" --output json | jq -c '.taskDefinition')
[ "$(family_of "$pinned")" = "$DEMO_TASK_FAMILY" ] || refuse "The registered revision is not in the demo family."
[ "$(echo "$check" | jq -r '.containerDefinitions[0].image')" = "$pinned_image" ] || refuse "The registered revision is not pinned to the built image."
[ "$(echo "$check" | jq -r '.executionRoleArn // "" | sub("^.*:role/"; "")')" = "$DEMO_EXECUTION_ROLE" ] || refuse "The registered revision does not use the demo execution role."
[ "$(echo "$check" | jq -r '.taskRoleArn // "" | sub("^.*:role/"; "")')" = "$DEMO_TASK_ROLE" ] || refuse "The registered revision does not use the demo task role."
echo "task_definition=$pinned" >> "$out"
echo "Pinned demo revision registered: ${pinned##*/}"

echo "Checks passed. Starting the guarded schema push on the pinned revision."
overrides=$(jq -cn --arg name "$container" \
  '{containerOverrides:[{name:$name,command:["sh","-c","npm run db:push:demo -- --force"]}]}')
task_arn=$(aws ecs run-task \
  --cluster "$ECS_CLUSTER" \
  --launch-type FARGATE \
  --task-definition "$pinned" \
  --network-configuration "$network" \
  --overrides "$overrides" \
  --started-by "github-deploy-demo-migrate-$RUN_ID" \
  --output json | jq -r '.tasks[0].taskArn // empty')
[ -n "$task_arn" ] || { echo "::error::The demo migration task did not start."; exit 1; }
echo "Demo migration task started."

aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$task_arn"
result=$(aws ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$task_arn" --output json)
exit_code=$(echo "$result" | jq -r '.tasks[0].containers[0].exitCode // "none"')
ran_digest=$(echo "$result" | jq -r '.tasks[0].containers[0].imageDigest // "<none>"')
echo "Demo migration exit code: $exit_code"

if [ "$exit_code" != "0" ]; then
  echo "::error::The demo migration failed or was refused by its own check. The demo service was not rolled forward and production will not start."
  exit 1
fi
if [ "$ran_digest" != "$EXPECTED_DIGEST" ]; then
  echo "::error::The demo migration ran on an image other than the one this run built. Stopping."
  exit 1
fi
echo "Demo schema push applied by the pinned image."
