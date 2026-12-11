#!/usr/bin/env bash
#
# Image checks against the digest this run built.
#
#   verify-image.sh exists <repository>
#       the digest is present in the repository
#   verify-image.sh tag <repository> <tag>
#       the tag points at the digest
#   verify-image.sh service <cluster> <service>
#       every running task of the service runs the digest
#
# Input (environment): EXPECTED_DIGEST
set -euo pipefail

: "${EXPECTED_DIGEST:?}"
case "$EXPECTED_DIGEST" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "::error::No verified image digest was handed to this step."; exit 1 ;;
esac

mode="${1:-}"
case "$mode" in
  exists)
    repository="${2:?repository}"
    found=$(aws ecr describe-images --repository-name "$repository" --image-ids "imageDigest=$EXPECTED_DIGEST" --output json 2>/dev/null \
      | jq -r '.imageDetails[0].imageDigest // empty' || true)
    if [ "$found" != "$EXPECTED_DIGEST" ]; then
      echo "::error::The image this run built is not in the expected repository. Stopping."
      exit 1
    fi
    echo "Image $EXPECTED_DIGEST is present."
    ;;
  tag)
    repository="${2:?repository}"
    tag="${3:?tag}"
    current=$(aws ecr describe-images --repository-name "$repository" --image-ids "imageTag=$tag" --output json 2>/dev/null \
      | jq -r '.imageDetails[0].imageDigest // empty' || true)
    if [ "$current" != "$EXPECTED_DIGEST" ]; then
      echo "::error::The tag does not point at the image this run verified. Stopping."
      echo "expected $EXPECTED_DIGEST"
      echo "current  ${current:-<none>}"
      exit 1
    fi
    echo "Tag points at the verified image ($EXPECTED_DIGEST)."
    ;;
  service)
    cluster="${2:?cluster}"
    service="${3:?service}"
    tasks=$(aws ecs list-tasks --cluster "$cluster" --service-name "$service" --desired-status RUNNING --output json | jq -r '.taskArns[]?')
    if [ -z "$tasks" ]; then
      echo "::error::$service has no running task to check."
      exit 1
    fi
    # shellcheck disable=SC2086
    digests=$(aws ecs describe-tasks --cluster "$cluster" --tasks $tasks --output json \
      | jq -r '.tasks[].containers[].imageDigest // "<none>"' | sort -u)
    if [ "$digests" != "$EXPECTED_DIGEST" ]; then
      echo "::error::$service is not running only the image this run verified."
      echo "expected $EXPECTED_DIGEST"
      echo "running:"
      echo "$digests"
      exit 1
    fi
    echo "$service runs the verified image ($EXPECTED_DIGEST)."
    ;;
  *)
    echo "usage: verify-image.sh exists <repository> | tag <repository> <tag> | service <cluster> <service>"
    exit 2
    ;;
esac
