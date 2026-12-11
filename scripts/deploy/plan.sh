#!/usr/bin/env bash
#
# Decides, once per deploy run, whether the demo stage runs before
# production. Makes no network call.
#
# Inputs (environment):
#   DEMO_DEPLOY_ENABLED  repository variable. The demo stage is on only when
#                        this is exactly the four characters "true".
#   EVENT_NAME           github.event_name
#   SKIP_DEMO            the manual skip_demo input ("true"/"false"; empty on push)
#   ACTOR, RUN_ID        recorded when the bypass is used
#
# Outputs (GITHUB_OUTPUT): demo_enabled, skip_demo_used, demo
#   demo=true  -> build once, demo migration + deploy + smoke, then production
#   demo=false -> production only, exactly as before this stage existed
set -euo pipefail

flag="${DEMO_DEPLOY_ENABLED-}"
event="${EVENT_NAME-}"
skip="${SKIP_DEMO-}"
out="${GITHUB_OUTPUT:-/dev/null}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

if [ "$flag" = "true" ]; then
  enabled=true
else
  enabled=false
  if [ -n "$flag" ]; then
    echo "::warning title=Demo stage off::DEMO_DEPLOY_ENABLED is set but is not exactly \"true\"; the demo stage is off."
  fi
fi

case "$skip" in
  true)
    if [ "$event" != "workflow_dispatch" ]; then
      echo "::error::skip_demo can only be given on a manual run."
      exit 1
    fi
    skip_used=true
    ;;
  false | "") skip_used=false ;;
  *)
    echo "::error::skip_demo must be true or false."
    exit 1
    ;;
esac

if [ "$enabled" = true ] && [ "$skip_used" = false ]; then demo=true; else demo=false; fi

{
  echo "demo_enabled=$enabled"
  echo "skip_demo_used=$skip_used"
  echo "demo=$demo"
} >> "$out"

{
  echo "### Deploy plan"
  echo ""
  echo "| | |"
  echo "|---|---|"
  echo "| Demo stage enabled | $enabled |"
  echo "| Manual bypass (skip_demo) | $skip_used |"
  echo "| Demo stage runs before production | $demo |"
} >> "$summary"

if [ "$skip_used" = true ]; then
  line="MANUAL BYPASS: skip_demo was used by ${ACTOR:-unknown} in run ${RUN_ID:-unknown}. Production deploys without the demo stage."
  echo "::warning title=Demo stage bypassed::$line"
  { echo ""; echo "> **$line**"; } >> "$summary"
  if [ "$enabled" = false ]; then
    echo "::notice::skip_demo was given while the demo stage is off; it changes nothing in this run."
  fi
fi

echo "demo_enabled=$enabled skip_demo_used=$skip_used demo=$demo"
