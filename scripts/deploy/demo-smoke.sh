#!/usr/bin/env bash
#
# Demo stage, step 3: is the demo environment up, on the commit this run
# built, and behaving as the demo? Production does not start unless this
# passes.
#
# Every request is a GET unless the signed-in part is switched on. Nothing
# is sent to production except one GET of its health endpoint. No AI
# request is made.
#
# Output is deliberately bare: check names and pass/fail only. No address,
# response body or record count is printed.
#
# Inputs (environment): DEMO_URL, PROD_URL, EXPECTED_SHA
#   SMOKE_MODE=monitor   (periodic check) skips the commit comparison;
#                        otherwise EXPECTED_SHA is required.
#   SMOKE_SIGNED_IN=true adds the sample sign-in and the sample-data check.
#                        Off by default; it stays off until restricted
#                        access and shared-account sign-in are verified.
set -uo pipefail

: "${DEMO_URL:?}" "${PROD_URL:?}"
mode="${SMOKE_MODE:-deploy}"
case "$mode" in
  deploy) : "${EXPECTED_SHA:?}" ;;
  monitor) EXPECTED_SHA="" ;;
  *) echo "::error::Unknown SMOKE_MODE."; exit 1 ;;
esac
if [ "$DEMO_URL" = "$PROD_URL" ]; then
  echo "::error::The demo address is the production address."
  exit 1
fi

TIMEOUT=15
RETRIES="${SMOKE_RETRIES:-3}"
DELAY="${SMOKE_RETRY_DELAY:-5}"
jar=$(mktemp)
body=$(mktemp)
trap 'rm -f "$jar" "$body"' EXIT
pass=0
fail=0
ok() { echo "✓ $1"; pass=$((pass + 1)); }
bad() { echo "✗ $1"; fail=$((fail + 1)); }

# fetch <method> <url> [json-body]: status on stdout, response in $body. Retries on transport errors and 5xx.
fetch() {
  local method="$1" url="$2" data="${3-}" status attempt tries="${FETCH_TRIES:-$RETRIES}"
  for attempt in $(seq 1 "$tries"); do
    if [ -n "$data" ]; then
      status=$(curl -sS -o "$body" -w "%{http_code}" --max-time "$TIMEOUT" -X "$method" -b "$jar" -c "$jar" \
        -H "Content-Type: application/json" -d "$data" "$url" 2>/dev/null || echo "000")
    else
      status=$(curl -sS -o "$body" -w "%{http_code}" --max-time "$TIMEOUT" -X "$method" -b "$jar" -c "$jar" "$url" 2>/dev/null || echo "000")
    fi
    case "$status" in
      000 | 5??) [ "$attempt" -lt "$tries" ] && sleep "$DELAY" ;;
      *) break ;;
    esac
  done
  echo "$status"
}

echo "=== Demo environment check ==="

status=$(fetch GET "$DEMO_URL/api/health")
if [ "$status" = "200" ] && [ "$(jq -r '.status // ""' "$body" 2>/dev/null)" = "healthy" ]; then ok "health"; else bad "health"; fi
release=$(jq -r '.release // ""' "$body" 2>/dev/null)
if [ "$mode" = "deploy" ]; then
  if [ "$release" = "$EXPECTED_SHA" ]; then ok "runs the commit this run built"; else bad "does not run the commit this run built"; fi
fi
# The task itself says traffic is open only if the database records a
# finished migration for this very build. A healthy answer without it, or an
# answer from a task that predates the field, does not count.
if [ "$(jq -r '.demoTraffic // ""' "$body" 2>/dev/null)" = "open" ]; then ok "traffic is open for this build"; else bad "traffic is not open for this build"; fi
if [ "$(jq -r '.environment // ""' "$body" 2>/dev/null)" = "demo" ] && [ "$(jq -r '.demo // false' "$body" 2>/dev/null)" = "true" ]; then
  ok "reports itself as the demo environment"
else
  bad "does not report itself as the demo environment"
fi

status=$(fetch GET "$DEMO_URL/")
if [ "$status" = "200" ] && grep -q "<div" "$body"; then ok "index page"; else bad "index page"; fi

status=$(fetch GET "$DEMO_URL/api/auth/user")
if [ "$status" = "401" ]; then ok "signed-out request is refused"; else bad "signed-out request is not refused"; fi

# Reference catalogs present; no payer connection configured. This endpoint
# answers 503 by design when no payer connection exists, so one attempt.
FETCH_TRIES=1 fetch GET "$DEMO_URL/api/health/data" > /dev/null
if [ "$(jq -r '.checks.icd10Catalog.ok // false' "$body" 2>/dev/null)" = "true" ] && [ "$(jq -r '.checks.cptCatalog.ok // false' "$body" 2>/dev/null)" = "true" ]; then
  ok "reference catalogs present"
else
  bad "reference catalogs missing"
fi
if [ "$(jq -r '.checks.stediConfigured.ok' "$body" 2>/dev/null)" = "false" ]; then ok "no payer connection configured"; else bad "a payer connection appears to be configured"; fi

if [ "${SMOKE_SIGNED_IN:-false}" = "true" ]; then
  status=$(fetch POST "$DEMO_URL/api/demo-login" "{}")
  if [ "$status" = "200" ] && [ -n "$(jq -r '.user.id // empty' "$body" 2>/dev/null)" ]; then ok "sample account sign-in"; else bad "sample account sign-in"; fi
  status=$(fetch GET "$DEMO_URL/api/patients")
  count=$(jq -r 'if type == "array" then length else (.patients // []) | length end' "$body" 2>/dev/null || echo 0)
  if [ "$status" = "200" ] && [ "${count:-0}" -ge 6 ] 2>/dev/null; then ok "sample data present"; else bad "sample data missing"; fi
else
  echo "· signed-in checks: off"
fi

# The other side of the separation, read-only: production's own health
# report says it is not the demo environment. (During a deploy, the
# production configuration is also checked, without any request to it.)
: > "$jar"
status=$(fetch GET "$PROD_URL/api/health")
if [ "$status" = "200" ] && [ "$(jq -r '.demo' "$body" 2>/dev/null)" = "false" ] && [ "$(jq -r '.environment // ""' "$body" 2>/dev/null)" != "demo" ]; then
  ok "production reports it is not the demo environment"
else
  bad "production does not report that it is not the demo environment"
fi

echo "=== Result: $pass passed, $fail failed ==="
if [ "$fail" -gt 0 ]; then
  if [ "$mode" = "monitor" ]; then echo "::error::Demo environment check failed."; else echo "::error::Demo environment check failed. Production will not start."; fi
  exit 1
fi
