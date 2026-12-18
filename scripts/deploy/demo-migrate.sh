#!/usr/bin/env bash
#
# Demo stage, step 1: pin the built image by digest in a new revision of
# the DEMO APPLICATION task definition and of the DEMO MIGRATION task
# definition, then run the guarded migration on the pinned migration
# revision.
#
# Two task definitions, two database logins:
#   - the application definition (DEMO_TASK_FAMILY) connects with a limited
#     login that cannot change the schema. It must not be able to read the
#     migration login's secret, and this step refuses if it names it;
#   - the migration definition (DEMO_MIGRATION_TASK_FAMILY) connects with
#     the migration login, from the secret named DEMO_MIGRATION_SECRET_NAME,
#     under its own execution role and with no task role. It is only ever
#     run here, as a one-off task; the service never runs it.
#
# Nothing is registered or started until every check below has passed. The
# checks read configuration only. The task then runs `npm run
# db:migrate:demo`: the application's own pre-migration check (it refuses a
# database that is not the demo's), the schema push, then reference data
# and the application login's privileges. Each part runs only if the one
# before it succeeded, and a non-zero exit stops this step.
#
# The image is fixed BEFORE the task starts: the revisions registered here
# name the image as <candidate repository>@<digest>, so neither can pull
# anything else, whatever any tag points at.
#
# Inputs (environment):
#   ECS_CLUSTER, DEMO_ECS_SERVICE, DEMO_TASK_FAMILY, DEMO_SECRET_PREFIX,
#   DEMO_EXECUTION_ROLE, DEMO_TASK_ROLE, DEMO_MIGRATION_TASK_FAMILY,
#   DEMO_MIGRATION_EXECUTION_ROLE, DEMO_MIGRATION_SECRET_NAME,
#   PROD_ECS_SERVICE, CANDIDATE_ECR_REPOSITORY,
#   CANDIDATE_IMAGE_REPOSITORY_URI, EXPECTED_DIGEST, RUN_ID
# Output (GITHUB_OUTPUT): task_definition (the pinned demo application revision)
set -euo pipefail

: "${ECS_CLUSTER:?}" "${DEMO_ECS_SERVICE:?}" "${DEMO_TASK_FAMILY:?}" "${DEMO_SECRET_PREFIX:?}"
: "${DEMO_EXECUTION_ROLE:?}" "${DEMO_TASK_ROLE:?}" "${PROD_ECS_SERVICE:?}"
: "${DEMO_MIGRATION_TASK_FAMILY:?}" "${DEMO_MIGRATION_EXECUTION_ROLE:?}" "${DEMO_MIGRATION_SECRET_NAME:?}"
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
[ "$DEMO_MIGRATION_TASK_FAMILY" != "$DEMO_TASK_FAMILY" ] || refuse "The migration task definition is the application task definition."
[ "$DEMO_MIGRATION_EXECUTION_ROLE" != "$DEMO_EXECUTION_ROLE" ] || refuse "The migration execution role is the application execution role."
case "$DEMO_MIGRATION_SECRET_NAME" in
  "$DEMO_SECRET_PREFIX"?*) ;;
  *) refuse "The migration secret is not under the demo prefix." ;;
esac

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
# The application must have no way to the migration login.
names_migration_secret=$(echo "$definition" | jq -r --arg s ":secret:$DEMO_MIGRATION_SECRET_NAME" \
  '[.containerDefinitions[0].secrets[]? | select(.valueFrom | contains($s)) | .name] | join(", ")')
[ -z "$names_migration_secret" ] || refuse "The demo application task definition reads the migration secret: $names_migration_secret."

# The migration task definition: its own family, its own execution role, no
# task role, and exactly one secret, the migration login's connection string.
migration=$(aws ecs describe-task-definition --task-definition "$DEMO_MIGRATION_TASK_FAMILY" --output json | jq -c '.taskDefinition')
migration_current=$(echo "$migration" | jq -r '.taskDefinitionArn // ""')
[ "$(family_of "$migration_current")" = "$DEMO_MIGRATION_TASK_FAMILY" ] || refuse "The migration task definition was not found."
[ "$(family_of "$migration_current")" != "$prod_family" ] || refuse "The migration task definition is the production task definition."
[ "$(echo "$migration" | jq '.containerDefinitions | length')" = "1" ] || refuse "The migration task definition must have exactly one container."
migration_container=$(echo "$migration" | jq -r '.containerDefinitions[0].name')
menv_of() { echo "$migration" | jq -r --arg n "$1" '[.containerDefinitions[0].environment[]? | select(.name == $n) | .value][0] // ""'; }
[ "$(menv_of DEMO_ENVIRONMENT)" = "true" ] || refuse "The migration task definition does not set DEMO_ENVIRONMENT=true."
[ "$(menv_of DEMO_DATABASE_HOST)" = "$(env_of DEMO_DATABASE_HOST)" ] || refuse "The migration task definition does not name the same database host as the demo application."
case "$(menv_of DEMO_RUNTIME_DATABASE_ROLE)" in
  [a-z_]*) ;;
  *) refuse "The migration task definition does not name the application's database login." ;;
esac
[ -z "$(menv_of DATABASE_URL)$(menv_of DIRECT_URL)" ] || refuse "The migration task definition sets a database address as a plain variable."
case "$(echo "$migration" | jq -r '.containerDefinitions[0].image')" in
  "$CANDIDATE_IMAGE_REPOSITORY_URI"@sha256:* | "$CANDIDATE_IMAGE_REPOSITORY_URI":*) ;;
  *) refuse "The migration task definition does not take its image from the candidate repository." ;;
esac
[ "$(echo "$migration" | jq -r '.executionRoleArn // "" | sub("^.*:role/"; "")')" = "$DEMO_MIGRATION_EXECUTION_ROLE" ] || refuse "The migration task definition does not use the migration execution role."
[ -z "$(echo "$migration" | jq -r '.taskRoleArn // ""')" ] || refuse "The migration task definition has a task role. It needs none."
migration_secrets=$(echo "$migration" | jq -r '[.containerDefinitions[0].secrets[]? | .name] | join(",")')
[ "$migration_secrets" = "DATABASE_URL" ] || refuse "The migration task definition must read exactly one secret, DATABASE_URL."
migration_db_secret=$(echo "$migration" | jq -r '.containerDefinitions[0].secrets[0].valueFrom')
case "${migration_db_secret##*:secret:}" in
  "$DEMO_MIGRATION_SECRET_NAME" | "$DEMO_MIGRATION_SECRET_NAME"-??????) ;;
  *) refuse "The migration task definition does not take DATABASE_URL from the migration secret." ;;
esac
case "$migration_db_secret" in
  arn:aws:secretsmanager:*:secret:*) ;;
  *) refuse "The migration task definition does not take DATABASE_URL from the migration secret." ;;
esac
[ "$migration_db_secret" != "$db_secret" ] || refuse "The application and the migration use the same database secret."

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

# The migration family, pinned the same way. This is the revision that runs.
migration_input=$(echo "$migration" | jq -c --arg image "$pinned_image" \
  'del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy, .deregisteredAt)
   | .containerDefinitions[0].image = $image')
migration_pinned=$(aws ecs register-task-definition --cli-input-json "$migration_input" --output json | jq -r '.taskDefinition.taskDefinitionArn // empty' || true)
[ -n "$migration_pinned" ] || { echo "::error::The pinned demo migration task definition could not be registered. Nothing was started."; exit 1; }
mcheck=$(aws ecs describe-task-definition --task-definition "$migration_pinned" --output json | jq -c '.taskDefinition')
[ "$(family_of "$migration_pinned")" = "$DEMO_MIGRATION_TASK_FAMILY" ] || refuse "The registered migration revision is not in the migration family."
[ "$(echo "$mcheck" | jq -r '.containerDefinitions[0].image')" = "$pinned_image" ] || refuse "The registered migration revision is not pinned to the built image."
[ "$(echo "$mcheck" | jq -r '.executionRoleArn // "" | sub("^.*:role/"; "")')" = "$DEMO_MIGRATION_EXECUTION_ROLE" ] || refuse "The registered migration revision does not use the migration execution role."
[ -z "$(echo "$mcheck" | jq -r '.taskRoleArn // ""')" ] || refuse "The registered migration revision has a task role."
[ "$(echo "$mcheck" | jq -r '[.containerDefinitions[0].secrets[]? | .valueFrom] | join(",")')" = "$migration_db_secret" ] || refuse "The registered migration revision does not read the migration secret alone."
echo "Pinned demo migration revision registered: ${migration_pinned##*/}"

echo "Checks passed. Starting the guarded migration on the pinned migration revision."
overrides=$(jq -cn --arg name "$migration_container" \
  '{containerOverrides:[{name:$name,command:["sh","-c","npm run db:migrate:demo"]}]}')
task_arn=$(aws ecs run-task \
  --cluster "$ECS_CLUSTER" \
  --launch-type FARGATE \
  --task-definition "$migration_pinned" \
  --network-configuration "$network" \
  --overrides "$overrides" \
  --started-by "github-deploy-demo-migrate-$RUN_ID" \
  --output json | jq -r '.tasks[0].taskArn // empty')
[ -n "$task_arn" ] || { echo "::error::The demo migration task did not start."; exit 1; }
echo "Demo migration task started."

# If the task cannot be shown to have stopped, the outcome is UNCERTAIN: fail
# with no rollout. A retry does not overlap it: the earlier run's retry hold is
# in the database, so no later run writes anything until an authorized
# operator has released it with a signed attestation (docs/demo-migration-hold.md).
if ! aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$task_arn"; then
  echo "::error::UNCERTAIN: the demo migration task could not be shown to have stopped. Do not retry until it has. The demo service was not rolled forward."
  exit 1
fi
result=$(aws ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$task_arn" --output json)
exit_code=$(echo "$result" | jq -r '.tasks[0].containers[0].exitCode // "none"')
ran_digest=$(echo "$result" | jq -r '.tasks[0].containers[0].imageDigest // "<none>"')
echo "Demo migration exit code: $exit_code"

if [ "$exit_code" = "75" ]; then
  echo "::error::UNCERTAIN: the demo migration lost its database lock or could not show its work had stopped. A retry hold is recorded in the database and stays until an authorized operator releases it with a signed attestation (docs/demo-migration-hold.md). Do not re-run this job to get past it. The demo service was not rolled forward."
  exit 1
fi
if [ "$exit_code" = "76" ]; then
  echo "::error::HELD: an earlier demo migration run left a retry hold, so this one started nothing and changed nothing. An authorized operator must check the earlier run and release the hold with a signed attestation, or adopt an older in-progress run into a hold first (docs/demo-migration-hold.md). The demo service was not rolled forward."
  exit 1
fi
if [ "$exit_code" != "0" ]; then
  echo "::error::The demo migration failed or was refused by its own check. The demo service was not rolled forward and production will not start."
  exit 1
fi
if [ "$ran_digest" != "$EXPECTED_DIGEST" ]; then
  echo "::error::The demo migration ran on an image other than the one this run built. Stopping."
  exit 1
fi
echo "Demo migration applied by the pinned image."
