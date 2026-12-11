#!/usr/bin/env bash
#
# Production job, first thing after its environment gate: make the image
# the demo stage tested the one production pulls. Until this step succeeds,
# nothing production can pull has changed.
#
# Order, each step refusing before the next:
#   1. this run is not stale: the demo service is still on the revision this
#      run pinned, running the digest this run built
#   2. that digest is still in the candidate repository
#   3. copy it, digest preserved, into the production repository under a
#      per-commit tag production does not use
#   4. confirm the copy has the same digest
#   5. only then repoint the tag production uses, naming the digest so the
#      registry rejects anything else
#
# Inputs (environment): ECS_CLUSTER, DEMO_ECS_SERVICE, DEMO_TASK_DEFINITION,
#   EXPECTED_DIGEST, EXPECTED_SHA, CANDIDATE_ECR_REPOSITORY,
#   CANDIDATE_IMAGE_REPOSITORY_URI, ECR_REPOSITORY, PROD_IMAGE_REPOSITORY_URI,
#   IMAGE_TAG, AWS_REGION
# Outputs (GITHUB_OUTPUT): previous_digest, promoted
set -euo pipefail

: "${ECS_CLUSTER:?}" "${DEMO_ECS_SERVICE:?}" "${DEMO_TASK_DEFINITION:?}" "${EXPECTED_DIGEST:?}" "${EXPECTED_SHA:?}"
: "${CANDIDATE_ECR_REPOSITORY:?}" "${CANDIDATE_IMAGE_REPOSITORY_URI:?}" "${ECR_REPOSITORY:?}" "${PROD_IMAGE_REPOSITORY_URI:?}"
: "${IMAGE_TAG:?}" "${AWS_REGION:?}"
out="${GITHUB_OUTPUT:-/dev/null}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
here="$(dirname "$0")"

refuse() {
  echo "::error title=Promotion refused::$1"
  echo "The image production pulls was not changed."
  exit 1
}
case "$EXPECTED_DIGEST" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) refuse "No tested image digest was handed to this step." ;;
esac
if [ "$CANDIDATE_ECR_REPOSITORY" = "$ECR_REPOSITORY" ]; then refuse "The candidate repository is the production repository."; fi

# 1. Stale run?
now=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$DEMO_ECS_SERVICE" --output json | jq -r '.services[0].taskDefinition // empty')
[ "$now" = "$DEMO_TASK_DEFINITION" ] || refuse "The demo environment has moved on since this run tested it. This run is stale."
EXPECTED_DIGEST="$EXPECTED_DIGEST" bash "$here/verify-image.sh" service "$ECS_CLUSTER" "$DEMO_ECS_SERVICE" \
  || refuse "The demo environment is no longer running the image this run tested."

# 2. Still there?
EXPECTED_DIGEST="$EXPECTED_DIGEST" bash "$here/verify-image.sh" exists "$CANDIDATE_ECR_REPOSITORY" \
  || refuse "The tested image is no longer in the candidate repository."

previous=$(aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids "imageTag=$IMAGE_TAG" --output json 2>/dev/null \
  | jq -r '.imageDetails[0].imageDigest // empty' || true)
echo "previous_digest=${previous:-none}" >> "$out"
echo "Image production pulled before this run: ${previous:-none}"

release_tag="release-${EXPECTED_SHA}"
if [ "$previous" = "$EXPECTED_DIGEST" ]; then
  echo "Production already pulls the tested image; nothing to copy."
else
  # 3. Copy, digest preserved, to a tag production does not use.
  command -v skopeo > /dev/null || refuse "The copy tool is not available on this runner."
  registry="${PROD_IMAGE_REPOSITORY_URI%%/*}"
  aws ecr get-login-password --region "$AWS_REGION" | skopeo login --username AWS --password-stdin "$registry" > /dev/null \
    || refuse "Could not sign in to the registry."
  skopeo copy --preserve-digests \
    "docker://${CANDIDATE_IMAGE_REPOSITORY_URI}@${EXPECTED_DIGEST}" \
    "docker://${PROD_IMAGE_REPOSITORY_URI}:${release_tag}" \
    || refuse "The tested image could not be copied."

  # 4. Same digest?
  EXPECTED_DIGEST="$EXPECTED_DIGEST" bash "$here/verify-image.sh" tag "$ECR_REPOSITORY" "$release_tag" \
    || refuse "The copy does not have the tested digest."

  # 5. Repoint. The registry rejects the call unless the manifest has this digest.
  manifest=$(aws ecr batch-get-image --repository-name "$ECR_REPOSITORY" --image-ids "imageDigest=$EXPECTED_DIGEST" --output json \
    | jq -r '.images[0].imageManifest // empty')
  [ -n "$manifest" ] || refuse "The copied image's manifest could not be read."
  aws ecr put-image --repository-name "$ECR_REPOSITORY" --image-tag "$IMAGE_TAG" \
    --image-manifest "$manifest" --image-digest "$EXPECTED_DIGEST" --output json > /dev/null \
    || { echo "::error::The production tag could not be repointed."; exit 1; }
fi

EXPECTED_DIGEST="$EXPECTED_DIGEST" bash "$here/verify-image.sh" tag "$ECR_REPOSITORY" "$IMAGE_TAG"
echo "promoted=true" >> "$out"
{
  echo ""
  echo "### Promotion"
  echo ""
  echo "| | |"
  echo "|---|---|"
  echo "| Commit | $EXPECTED_SHA |"
  echo "| Tested and promoted image | $EXPECTED_DIGEST |"
  echo "| Previous production image | ${previous:-none} |"
} >> "$summary"
echo "Production now pulls the image the demo stage tested."
