#!/usr/bin/env bash
#
# Proves, from configuration alone, that production does not offer the
# sample sign-in and is not running as the demo environment. Fails closed:
# anything it cannot prove is a refusal.
#
# It reads the task definition the production service is actually on and
# looks only at the intended application container. It refuses when:
#   - the service or task definition cannot be read, or the answer is
#     malformed or ambiguous (no service, several, not active, no such
#     container, several containers of that name)
#   - either switch is declared more than once, or under a different
#     spelling of its name, or in another container
#   - either switch is on, or has a value this script cannot read as off
#   - either switch is supplied from a secret (the value is not inspected)
#   - the container loads environment files (their contents are not
#     inspected, so the effective value cannot be known)
# Off means: not declared, or declared with one of: "", false, 0, no, off.
#
# It sends nothing to production and prints only the verdict.
#
# Inputs (environment): ECS_CLUSTER, PROD_ECS_SERVICE, PROD_CONTAINER_NAME
set -uo pipefail

: "${ECS_CLUSTER:?}" "${PROD_ECS_SERVICE:?}" "${PROD_CONTAINER_NAME:?}"

refuse() {
  echo "::error title=Production configuration not proven::$1"
  echo "Stopping. Nothing was started."
  exit 1
}

services=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$PROD_ECS_SERVICE" --output json 2>/dev/null) \
  || refuse "The production service configuration could not be read."
task_def=$(echo "$services" | jq -r --arg n "$PROD_ECS_SERVICE" '
  [.services[]? | select(.serviceName == $n)]
  | if length != 1 then "!count"
    elif .[0].status != "ACTIVE" then "!inactive"
    else (.[0].taskDefinition // "!none") end' 2>/dev/null) || refuse "The production service answer could not be parsed."
case "$task_def" in
  "!count") refuse "The production service was not found exactly once." ;;
  "!inactive") refuse "The production service is not active." ;;
  "" | "!none") refuse "The production service names no task definition." ;;
esac
echo "$task_def" | grep -Eq '^arn:aws:ecs:[a-z0-9-]+:[0-9]{12}:task-definition/[A-Za-z0-9_-]+:[0-9]+$' \
  || refuse "The production service's task definition reference is malformed."

definition=$(aws ecs describe-task-definition --task-definition "$task_def" --output json 2>/dev/null) \
  || refuse "The production task definition could not be read."

verdict=$(echo "$definition" | jq -r --arg arn "$task_def" --arg container "$PROD_CONTAINER_NAME" '
  def norm: ascii_downcase | gsub("^\\s+|\\s+$"; "");
  def is_switch: ascii_upcase | (. == "DEMO_LOGIN_ENABLED" or . == "DEMO_ENVIRONMENT");
  def exact: . == "DEMO_LOGIN_ENABLED" or . == "DEMO_ENVIRONMENT";
  def listed($field): (.[$field] // []) | if type == "array" then . else error("malformed") end;

  .taskDefinition as $td
  | if ($td | type) != "object" then "The production task definition answer is malformed."
    elif ($td.taskDefinitionArn // "") != $arn then "The task definition returned is not the one the production service is on."
    elif ($td.containerDefinitions | type) != "array" then "The production task definition lists no containers."
    else
      [$td.containerDefinitions[] | select((.name // "") == $container)] as $mine
      | [$td.containerDefinitions[] | select((.name // "") != $container)] as $others
      | if ($mine | length) == 0 then "The intended application container is not in the production task definition."
        elif ($mine | length) > 1 then "The production task definition has more than one container with the intended name."
        else
          $mine[0] as $c
          | ($c | listed("environment")) as $env
          | ($c | listed("secrets")) as $secrets
          | ($c | listed("environmentFiles")) as $files
          | [$others[] | (listed("environment") + listed("secrets"))[] | select(((.name // "") | tostring) | is_switch)] as $elsewhere
          | if any(($env + $secrets)[]; (.name | type) != "string") then "An environment entry in the production container is malformed."
            elif ($files | length) > 0 then "The production container loads environment files, so its effective settings cannot be verified."
            elif ($elsewhere | length) > 0 then "A demo-only switch is declared in another container of the production task definition."
            elif any($secrets[]; .name | is_switch) then "A demo-only switch is supplied from a secret, so its value cannot be verified."
            elif any($env[]; (.name | is_switch) and (.name | exact | not)) then "A demo-only switch is declared under a different spelling of its name."
            else
              [ "DEMO_LOGIN_ENABLED", "DEMO_ENVIRONMENT" ] | map(. as $name
                | [$env[] | select(.name == $name)] as $decl
                | if ($decl | length) > 1 then "dup"
                  elif ($decl | length) == 0 then "off"
                  elif ($decl[0].value | type) != "string" and ($decl[0] | has("value")) then "odd"
                  else (($decl[0].value // "") | norm) as $v
                    | if $v == "true" then "on"
                      elif ($v == "" or $v == "false" or $v == "0" or $v == "no" or $v == "off") then "off"
                      else "odd" end
                  end)
              | if any(.[]; . == "dup") then "A demo-only switch is declared more than once in the production container."
                elif any(.[]; . == "on") then "Production configuration enables a demo-only switch."
                elif any(.[]; . == "odd") then "A demo-only switch has a value that cannot be read as off."
                else "ok" end
            end
        end
    end' 2>/dev/null) || refuse "The production task definition could not be evaluated."

[ -n "$verdict" ] || refuse "The production task definition could not be evaluated."
[ "$verdict" = "ok" ] || refuse "$verdict"
echo "Production configuration: sample sign-in off, demo switch off (checked on the task definition the service is on)."
