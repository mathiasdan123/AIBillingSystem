#!/usr/bin/env bash
#
# Confirms that an image in use is the one this run built and verified.
#
#   verify-image.sh registry
#       the tag services pull still points at EXPECTED_DIGEST
#   verify-image.sh service <cluster> <service>
#       every running task of the service runs EXPECTED_DIGEST
#
# Inputs (environment): EXPECTED_DIGEST, and for "registry": ECR_REPOSITORY, IMAGE_TAG
set -euo pipefail

: "${EXPECTED_DIGEST:?}"
case "$EXPECTED_DIGEST" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "::error::No verified image digest was handed to this step."; exit 1 ;;
esac

mode="${1:-}"
case "$mode" in
  registry)
    : "${ECR_REPOSITORY:?}" "${IMAGE_TAG:?}"
    current=$(aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids "imageTag=$IMAGE_TAG" --output json \
      | jq -r '.imageDetails[0].imageDigest // empty')
    if [ "$current" != "$EXPECTED_DIGEST" ]; then
      echo "::error::The image tag no longer points at the image this run verified. Something else was built in between. Stopping."
      echo "expected $EXPECTED_DIGEST"
      echo "current  ${current:-<none>}"
      exit 1
    fi
    echo "Registry tag points at the verified image ($EXPECTED_DIGEST)."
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
    echo "usage: verify-image.sh registry | service <cluster> <service>"
    exit 2
    ;;
esac
