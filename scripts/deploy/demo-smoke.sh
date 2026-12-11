#!/usr/bin/env bash
#
# Demo stage, step 3: is the demo environment up, on the commit this run
# built, behaving as the demo, with its sample data present? Production
# does not start unless this passes.
#
# It signs in with the demo's own sample account and reads the patient
# list. It makes no AI request and sends nothing outward.
#
# Inputs (environment): DEMO_URL, PROD_URL, and EXPECTED_SHA.
#   SMOKE_MODE=monitor (the periodic health check) is the same test without
#   the commit comparison; in every other case EXPECTED_SHA is required.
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

echo "=== Demo smoke test: $DEMO_URL ==="

status=$(fetch GET "$DEMO_URL/api/health")
if [ "$status" = "200" ] && [ "$(jq -r '.status // ""' "$body" 2>/dev/null)" = "healthy" ]; then ok "health is healthy"; else bad "health (HTTP $status)"; fi
release=$(jq -r '.release // ""' "$body" 2>/dev/null)
if [ "$mode" = "monitor" ]; then
  echo "· running release: ${release:-unknown}"
elif [ "$release" = "$EXPECTED_SHA" ]; then ok "runs the commit this run built"; else bad "runs \"$release\", expected $EXPECTED_SHA"; fi
if [ "$(jq -r '.environment // ""' "$body" 2>/dev/null)" = "demo" ] && [ "$(jq -r '.demo // false' "$body" 2>/dev/null)" = "true" ]; then
  ok "reports itself as the demo environment"
else
  bad "does not report itself as the demo environment"
fi

status=$(fetch GET "$DEMO_URL/")
if [ "$status" = "200" ] && grep -q "<div" "$body"; then ok "index page"; else bad "index page (HTTP $status)"; fi

status=$(fetch GET "$DEMO_URL/api/auth/user")
if [ "$status" = "401" ]; then ok "signed-out request is refused (401)"; else bad "signed-out request returned HTTP $status, expected 401"; fi

# Reference catalogs present; no payer connection configured. This endpoint
# answers 503 by design when no payer connection exists, so one attempt.
FETCH_TRIES=1 fetch GET "$DEMO_URL/api/health/data" > /dev/null
if [ "$(jq -r '.checks.icd10Catalog.ok // false' "$body" 2>/dev/null)" = "true" ] && [ "$(jq -r '.checks.cptCatalog.ok // false' "$body" 2>/dev/null)" = "true" ]; then
  ok "reference catalogs present"
else
  bad "reference catalogs missing"
fi
if [ "$(jq -r '.checks.stediConfigured.ok' "$body" 2>/dev/null)" = "false" ]; then ok "no payer connection configured"; else bad "a payer connection appears to be configured"; fi

status=$(fetch POST "$DEMO_URL/api/demo-login" "{}")
if [ "$status" = "200" ] && [ -n "$(jq -r '.user.id // empty' "$body" 2>/dev/null)" ]; then ok "sample account sign-in"; else bad "sample account sign-in (HTTP $status)"; fi

status=$(fetch GET "$DEMO_URL/api/patients")
count=$(jq -r 'if type == "array" then length else (.patients // []) | length end' "$body" 2>/dev/null || echo 0)
if [ "$status" = "200" ] && [ "${count:-0}" -ge 6 ] 2>/dev/null; then ok "sample patients present ($count)"; else bad "sample patients: HTTP $status, count ${count:-0}, expected at least 6"; fi

# The other side of the separation: production does not offer the sample sign-in.
: > "$jar"
status=$(fetch POST "$PROD_URL/api/demo-login" "{}")
if [ "$status" = "404" ]; then ok "production does not offer the sample sign-in (404)"; else bad "production sample sign-in returned HTTP $status, expected 404"; fi

echo "=== Result: $pass passed, $fail failed ==="
if [ "$fail" -gt 0 ]; then
  if [ "$mode" = "monitor" ]; then echo "::error::Demo health check failed."; else echo "::error::Demo smoke test failed. Production will not start."; fi
  exit 1
fi
