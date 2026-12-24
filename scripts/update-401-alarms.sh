#!/usr/bin/env bash
#
# update-401-alarms.sh — raise the noisy therapybill-high-401-rate
# threshold, and add a separate alarm for real failed logins.
#
# Background
# ----------
# therapybill-high-401-rate counts the custom metric
# TherapyBill/Security FailedAuthAttempts, sourced from a metric filter on
# /ecs/therapybill-app matching any " 401 " response line. In practice that
# metric is dominated by routine internet scanning: an anonymous crawler
# GETs every protected /api/* path once each (all gated by isAuthenticated,
# which returns 401 with no session), producing ~59 refusals per pass —
# just over the alarm's threshold of 50, so almost every scan fires it.
# A code review (2026-12-24) found no data exposed by this traffic: every
# data-bearing route is properly gated, and the 401s are indistinguishable
# from a logged-out tab hitting a bookmarked page.
#
# A *real* failed login (wrong password / unknown email at POST
# /api/auth/login) is a completely different signal and the one actually
# worth paging on, but it was never broken out — it was just more 401s
# mixed into the same noisy metric.
#
# This script, together with the `code` fields added in this same PR
# (server/replitAuth.ts's isAuthenticated -> "AUTH_REQUIRED",
# server/routes/localAuth.ts's login failure -> "INVALID_CREDENTIALS"),
# does two things:
#
#   1. Raises therapybill-high-401-rate's threshold 50 -> 100. That's
#      roughly 2x one scan pass (~59), so a single routine scan no longer
#      pages, but two overlapping scans or a real elevated-401 event
#      (~118+) still does.
#   2. Creates a new metric filter (FailedLoginAttempts) matching
#      " 401 " "INVALID_CREDENTIALS" on the same log group, and a new
#      alarm (therapybill-failed-login-rate) on it. Threshold is 20 in the
#      existing alarm's evaluation window: normal traffic is a handful of
#      mistyped passwords; 20 is sized to catch credential-stuffing /
#      brute-force while tolerating a burst of locked-out users after a
#      shared-password reset email goes out. It reuses the existing
#      alarm's period, evaluation periods, and SNS alarm actions (read live
#      below, not hardcoded), so it pages the same on-call path as
#      therapybill-high-401-rate.
#
# This repo has no CloudFormation/CDK for either alarm (same situation as
# the ForbiddenAccess metric filter — see
# scripts/update-forbidden-access-metric-filter.sh); they're
# console/CLI-managed. This script is the equivalent for the 401 alarms:
# read-only by default, idempotent, and does nothing until you pass
# --apply.
#
# Does NOT touch the lambda/auto-blocker Lambda's own per-IP THRESHOLD
# (bumped 50 -> 100 in this PR to stay in sync, per its existing comment)
# -- that's deployed separately via lambda/auto-blocker/deploy.sh.
#
# Usage:
#   scripts/update-401-alarms.sh              # dry run: show current + planned state
#   scripts/update-401-alarms.sh --apply      # apply the changes
#
# Requires: aws CLI v2.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
LOG_GROUP="/ecs/therapybill-app"
EXISTING_ALARM="therapybill-high-401-rate"
NEW_ALARM="therapybill-failed-login-rate"
NEW_FILTER_NAME="FailedLoginAttempts"
NEW_METRIC_NAME="FailedLoginAttempts"
METRIC_NS="TherapyBill/Security"
NEW_THRESHOLD_EXISTING=100
NEW_THRESHOLD_LOGIN=20
NEW_FILTER_PATTERN='" 401 " "INVALID_CREDENTIALS"'

APPLY=false
if [[ "${1:-}" == "--apply" ]]; then
  APPLY=true
fi

echo "=== Current state: $EXISTING_ALARM ==="
CURRENT_ALARM_JSON=$(aws --region "$REGION" cloudwatch describe-alarms \
  --alarm-names "$EXISTING_ALARM" --output json)

EXISTING_COUNT=$(echo "$CURRENT_ALARM_JSON" | python3 -c "import json,sys; d=json.load(sys.stdin); print(len(d.get('MetricAlarms', [])))")
if [[ "$EXISTING_COUNT" -eq 0 ]]; then
  echo "Alarm '$EXISTING_ALARM' not found in $REGION. Aborting -- check the name/region." >&2
  exit 1
fi

echo "$CURRENT_ALARM_JSON" | python3 -c "
import json, sys
a = json.load(sys.stdin)['MetricAlarms'][0]
print(f\"  Namespace/Metric:   {a['Namespace']}/{a['MetricName']}\")
print(f\"  Threshold:          {a['Threshold']}\")
print(f\"  Period/Evaluation:  {a['Period']}s x {a['EvaluationPeriods']}\")
print(f\"  ComparisonOperator: {a['ComparisonOperator']}\")
print(f\"  Statistic:          {a.get('Statistic', a.get('ExtendedStatistic'))}\")
print(f\"  AlarmActions:       {a.get('AlarmActions', [])}\")
print(f\"  OKActions:          {a.get('OKActions', [])}\")
"

echo
echo "Planned change: Threshold -> $NEW_THRESHOLD_EXISTING (everything else unchanged)."
echo

echo "=== New alarm to create: $NEW_ALARM ==="
echo "  Metric filter '$NEW_FILTER_NAME' on log group '$LOG_GROUP':"
echo "    pattern: $NEW_FILTER_PATTERN"
echo "    -> metric $METRIC_NS/$NEW_METRIC_NAME"
echo "  Alarm: same period/evaluation/actions as $EXISTING_ALARM above, threshold $NEW_THRESHOLD_LOGIN."
echo

if [[ "$APPLY" != "true" ]]; then
  echo "Dry run. Re-run with --apply to actually make these changes."
  exit 0
fi

echo "Applying..."

echo "1) Raising $EXISTING_ALARM threshold to $NEW_THRESHOLD_EXISTING..."
echo "$CURRENT_ALARM_JSON" | python3 -c "
import json, sys
a = json.load(sys.stdin)['MetricAlarms'][0]
a['Threshold'] = $NEW_THRESHOLD_EXISTING
# put-metric-alarm takes a flat set of args, not the describe-alarms shape --
# pull out only what it accepts.
keep = ['AlarmName','AlarmDescription','ActionsEnabled','OKActions','AlarmActions',
        'InsufficientDataActions','MetricName','Namespace','Statistic','Dimensions',
        'Period','Unit','EvaluationPeriods','DatapointsToAlarm','Threshold',
        'ComparisonOperator','TreatMissingData']
out = {k: a[k] for k in keep if k in a}
json.dump(out, sys.stdout)
" > /tmp/update-401-alarms.existing.json

aws --region "$REGION" cloudwatch put-metric-alarm --cli-input-json file:///tmp/update-401-alarms.existing.json
rm -f /tmp/update-401-alarms.existing.json
echo "   Done."

echo "2) Creating metric filter '$NEW_FILTER_NAME'..."
aws --region "$REGION" logs put-metric-filter \
  --log-group-name "$LOG_GROUP" \
  --filter-name "$NEW_FILTER_NAME" \
  --filter-pattern "$NEW_FILTER_PATTERN" \
  --metric-transformations \
    metricName="$NEW_METRIC_NAME",metricNamespace="$METRIC_NS",metricValue=1,defaultValue=0
echo "   Done."

echo "3) Creating alarm '$NEW_ALARM'..."
echo "$CURRENT_ALARM_JSON" | python3 -c "
import json, sys
a = json.load(sys.stdin)['MetricAlarms'][0]
out = {
    'AlarmName': '$NEW_ALARM',
    'AlarmDescription': 'Real failed logins (wrong password / unknown email) at POST /api/auth/login, as opposed to anonymous 401s from scanning. See scripts/update-401-alarms.sh.',
    'ActionsEnabled': a.get('ActionsEnabled', True),
    'OKActions': a.get('OKActions', []),
    'AlarmActions': a.get('AlarmActions', []),
    'InsufficientDataActions': a.get('InsufficientDataActions', []),
    'MetricName': '$NEW_METRIC_NAME',
    'Namespace': '$METRIC_NS',
    'Statistic': a.get('Statistic', 'Sum'),
    'Period': a['Period'],
    'EvaluationPeriods': a['EvaluationPeriods'],
    'Threshold': $NEW_THRESHOLD_LOGIN,
    'ComparisonOperator': a['ComparisonOperator'],
    'TreatMissingData': a.get('TreatMissingData', 'notBreaching'),
}
json.dump(out, sys.stdout)
" > /tmp/update-401-alarms.new.json

aws --region "$REGION" cloudwatch put-metric-alarm --cli-input-json file:///tmp/update-401-alarms.new.json
rm -f /tmp/update-401-alarms.new.json
echo "   Done."

echo
echo "=== Applied ==="
echo "  $EXISTING_ALARM threshold -> $NEW_THRESHOLD_EXISTING"
echo "  $NEW_ALARM created, threshold $NEW_THRESHOLD_LOGIN"
echo
echo "Don't forget: lambda/auto-blocker/deploy.sh to ship the matching"
echo "THRESHOLD bump in lambda_function.py, if you want the auto-blocker's"
echo "per-IP threshold to stay in sync with the alarm."
