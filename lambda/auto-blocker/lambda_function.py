"""
Auto-blocker Lambda for TherapyBill AI.

Triggered by SNS when therapybill-high-401-rate fires. Queries WAF logs
for the previous 20 minutes, identifies any IP that sent more than
THRESHOLD requests, and adds it to the therapybill-scanner-blocklist —
UNLESS the IP is in the allowlist (SSM parameter
/therapybill/security/known-tooling-ips).

Sends an SNS notification (therapybill-waf-alerts) summarizing every
firing: what was blocked, what was skipped because allowlisted, what
was already in the blocklist. So the on-call doesn't have to log into
the console to know what just happened.

Idempotent: skips IPs already in the blocklist. Defensive: never blocks
private/internal CIDRs, never blocks an allowlisted IP.

Changelog:
  2026-06-03: THRESHOLD 100→50 (match alarm threshold); LOOKBACK 15→20 min
              (more ingestion buffer); limit 10→25 (catch distributed attacks);
              hostname-based cloud-provider flagging for AWS EC2/GCP/Azure
              ranges that slip through threshold (flag for human review).
  2026-12-24: THRESHOLD 50→100 (match therapybill-high-401-rate's threshold
              bump -- see scripts/update-401-alarms.sh. Routine scanning was
              tripping the alarm at ~59 hits/pass against a threshold of 50;
              raised both so a single scan no longer triggers blocking or
              paging, while a real elevated-401 event still does).
"""
import json
import time
import ipaddress
import os
import socket
import boto3

REGION = "us-east-1"
WAF_LOG_GROUP = "aws-waf-logs-therapybill-prod"
IPSET_NAME = "therapybill-scanner-blocklist"
IPSET_ID = "e1eefff7-61fc-4019-9b98-0a20b3427e78"
IPSET_SCOPE = "REGIONAL"

# Matches therapybill-high-401-rate's alarm threshold (see
# scripts/update-401-alarms.sh for the 2026-12-24 bump from 50 to 100 --
# routine scanner traffic was tripping both at ~59 hits/pass).
THRESHOLD = 100

# Extended from 15 to 20 min to give WAF→CloudWatch ingestion more buffer.
# The 5-09 post-mortem found a 2-5 min lag; 20 min is a comfortable margin.
LOOKBACK_MINUTES = 20

ALLOWLIST_PARAMETER = "/therapybill/security/known-tooling-ips"
NOTIFY_TOPIC_ARN = os.environ.get(
    "NOTIFY_TOPIC_ARN",
    "arn:aws:sns:us-east-1:773320320189:therapybill-waf-alerts",
)

# Hostname suffixes that identify cloud-provider compute IPs. We don't
# auto-block these wholesale (too many legitimate services), but we flag
# them in the notification so a human can decide. Scanners increasingly
# launch from rented cloud VMs to bypass IP reputation.
CLOUD_COMPUTE_SUFFIXES = (
    ".compute-1.amazonaws.com",   # AWS EC2 us-east-1
    ".compute.amazonaws.com",     # AWS EC2 other regions
    ".bc.googleusercontent.com",  # GCP
    ".cloudapp.azure.com",        # Azure
    ".digitalocean.com",          # DigitalOcean
    ".linode.com",                # Linode/Akamai
    ".vultr.com",                 # Vultr
)

logs = boto3.client("logs", region_name=REGION)
wafv2 = boto3.client("wafv2", region_name=REGION)
ssm = boto3.client("ssm", region_name=REGION)
sns = boto3.client("sns", region_name=REGION)


def is_internal_ip(ip_str: str) -> bool:
    """Refuse to ever block our own infrastructure or known-good ranges."""
    try:
        ip = ipaddress.ip_address(ip_str)
        return (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
        )
    except ValueError:
        return True  # if we can't parse it, don't block


def is_cloud_compute_ip(ip_str: str) -> tuple:
    """Return (True, hostname) if the IP reverse-resolves to a known
    cloud-compute hostname, otherwise (False, None). Best-effort — a
    DNS timeout returns (False, None) so it never blocks the main flow."""
    try:
        hostname = socket.gethostbyaddr(ip_str)[0]
        for suffix in CLOUD_COMPUTE_SUFFIXES:
            if hostname.endswith(suffix):
                return True, hostname
        return False, hostname
    except Exception:
        return False, None


def load_allowlist() -> list:
    """Fetch the known-tooling allowlist from SSM Parameter Store."""
    try:
        resp = ssm.get_parameter(Name=ALLOWLIST_PARAMETER)
        raw = resp["Parameter"]["Value"]
        if not raw or raw.strip() == "":
            return []
        entries = [e.strip() for e in raw.split(",") if e.strip()]
        networks = []
        for entry in entries:
            try:
                networks.append(ipaddress.ip_network(entry, strict=False))
            except ValueError:
                print(f"  WARN: bad allowlist entry, skipping: {entry!r}")
        return networks
    except ssm.exceptions.ParameterNotFound:
        print(f"  Allowlist parameter {ALLOWLIST_PARAMETER} not found — treating as empty")
        return []
    except Exception as e:
        print(f"  WARN: failed to load allowlist ({type(e).__name__}: {e}) — treating as empty")
        return []


def ip_in_allowlist(ip_str: str, allowlist: list) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
        return any(ip in net for net in allowlist)
    except ValueError:
        return False


def notify(subject: str, body: str) -> None:
    """Best-effort SNS notification."""
    if not NOTIFY_TOPIC_ARN:
        return
    try:
        sns.publish(TopicArn=NOTIFY_TOPIC_ARN, Subject=subject[:100], Message=body)
    except Exception as e:
        print(f"  WARN: SNS publish failed: {e}")


def lambda_handler(event, context):
    print(f"Triggered. Event: {json.dumps(event)[:500]}")

    end = int(time.time())
    start = end - LOOKBACK_MINUTES * 60

    allowlist = load_allowlist()
    print(f"Allowlist has {len(allowlist)} entries")

    # Raised limit from 10→25 to surface more IPs in distributed attacks.
    query = (
        'fields httpRequest.clientIp '
        '| stats count(*) as cnt by httpRequest.clientIp '
        '| sort cnt desc | limit 25'
    )
    qid = logs.start_query(
        logGroupName=WAF_LOG_GROUP,
        startTime=start,
        endTime=end,
        queryString=query,
    )["queryId"]

    for _ in range(30):
        time.sleep(1)
        r = logs.get_query_results(queryId=qid)
        if r["status"] == "Complete":
            break
    else:
        print("Query timed out")
        notify(
            "TherapyBill auto-blocker: query timeout",
            "WAF Logs Insights query did not complete within 30s. Run:\n"
            "  scripts/triage-401-spike.sh --hours 1",
        )
        return {"status": "query_timeout"}

    candidates = []
    for row in r["results"]:
        ip = next((f["value"] for f in row if f["field"] == "httpRequest.clientIp"), None)
        cnt_str = next((f["value"] for f in row if f["field"] == "cnt"), "0")
        try:
            cnt = int(cnt_str)
        except ValueError:
            continue
        if not ip:
            continue
        candidates.append((ip, cnt))

    # Get current blocklist
    ipset = wafv2.get_ip_set(Name=IPSET_NAME, Scope=IPSET_SCOPE, Id=IPSET_ID)
    current_blocklist = set(ipset["IPSet"]["Addresses"])
    lock = ipset["LockToken"]

    to_block = []
    flagged_cloud = []      # above threshold but resolves to cloud compute — block + flag
    skipped_low = []
    skipped_internal = []
    skipped_allowlisted = []
    skipped_already_blocked = []

    for ip, cnt in candidates:
        if is_internal_ip(ip):
            skipped_internal.append((ip, cnt, None))
            continue
        if f"{ip}/32" in current_blocklist:
            skipped_already_blocked.append((ip, cnt))
            continue
        if cnt < THRESHOLD:
            skipped_low.append((ip, cnt))
            continue
        if ip_in_allowlist(ip, allowlist):
            skipped_allowlisted.append((ip, cnt))
            continue
        # Block it. Also check if it's a cloud-compute IP so we can flag in notification.
        is_cloud, hostname = is_cloud_compute_ip(ip)
        to_block.append((ip, cnt))
        if is_cloud:
            flagged_cloud.append((ip, cnt, hostname))

    blocked_now = []
    if to_block:
        updated = list(current_blocklist) + [f"{ip}/32" for ip, _ in to_block]
        wafv2.update_ip_set(
            Name=IPSET_NAME,
            Scope=IPSET_SCOPE,
            Id=IPSET_ID,
            Addresses=updated,
            LockToken=lock,
        )
        blocked_now = to_block

    print(f"Blocked now: {blocked_now}")
    print(f"Cloud-compute IPs among blocked: {flagged_cloud}")
    print(f"Skipped (allowlisted): {skipped_allowlisted}")
    print(f"Skipped (already blocked): {skipped_already_blocked}")

    lines = ["TherapyBill high-401-rate alarm fired. Summary:"]
    lines.append(f"  Window: last {LOOKBACK_MINUTES} min | Threshold: {THRESHOLD} requests")
    lines.append("")
    if blocked_now:
        lines.append(f"BLOCKED ({len(blocked_now)}):")
        for ip, cnt in blocked_now:
            cloud_note = next((f" ← cloud compute: {h}" for i, _, h in flagged_cloud if i == ip), "")
            lines.append(f"  {ip}  ({cnt} requests){cloud_note}")
        lines.append("")
    if flagged_cloud:
        lines.append("NOTE: cloud-compute IPs were blocked above. These are scanner bots")
        lines.append("running from rented VMs (AWS EC2 / GCP / Azure). The individual IPs")
        lines.append("are blocked; consider whether the source ASN warrants rate-limiting.")
        lines.append("")
    if skipped_allowlisted:
        lines.append(f"SKIPPED — on allowlist ({len(skipped_allowlisted)}):")
        for ip, cnt in skipped_allowlisted:
            lines.append(f"  {ip}  ({cnt} requests) — investigate why your tooling is hitting this hard")
        lines.append("")
    if skipped_already_blocked:
        lines.append(f"Already blocked ({len(skipped_already_blocked)}):")
        for ip, cnt in skipped_already_blocked:
            lines.append(f"  {ip}  ({cnt} requests)")
        lines.append("")
    if not blocked_now and not skipped_allowlisted and not skipped_already_blocked:
        lines.append("No IPs above threshold. Alarm may have fired on a distributed pattern —")
        lines.append("run scripts/triage-401-spike.sh for a wider view.")
        if skipped_low:
            lines.append("")
            lines.append(f"Top sub-threshold IPs ({len(skipped_low)}):")
            for ip, cnt in skipped_low[:5]:
                lines.append(f"  {ip}  ({cnt} requests)")
    lines.append("")
    lines.append("Allowlist: scripts/known-tooling-ips.txt + scripts/sync-allowlist-to-ssm.sh")
    notify(
        f"TherapyBill auto-blocker: {len(blocked_now)} blocked, {len(skipped_allowlisted)} on allowlist",
        "\n".join(lines),
    )

    return {
        "status": "ok",
        "blocked": [ip for ip, _ in blocked_now],
        "cloud_compute_blocked": [ip for ip, _, _ in flagged_cloud],
        "allowlisted_skipped": [ip for ip, _ in skipped_allowlisted],
        "already_blocked": [ip for ip, _ in skipped_already_blocked],
    }
