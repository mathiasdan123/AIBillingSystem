#!/usr/bin/env bash
#
# Builds the image once for a run that has the demo stage on, into the
# CANDIDATE repository, and reports its digest. Production's task definition
# does not reference that repository, so nothing production can pull changes
# here. Every later stage of the run uses the digest reported by this step.
#
# Inputs (environment): TARGET_SHA, S3_BUCKET, CANDIDATE_S3_PREFIX,
#   CANDIDATE_CODEBUILD_PROJECT, CANDIDATE_ECR_REPOSITORY, RUN_ID, RUN_ATTEMPT
# Outputs (GITHUB_OUTPUT): build_id, tag, digest
set -euo pipefail

: "${TARGET_SHA:?}" "${S3_BUCKET:?}" "${CANDIDATE_S3_PREFIX:?}" "${CANDIDATE_CODEBUILD_PROJECT:?}"
: "${CANDIDATE_ECR_REPOSITORY:?}" "${RUN_ID:?}" "${RUN_ATTEMPT:?}"
out="${GITHUB_OUTPUT:-/dev/null}"
work="${RUNNER_TEMP:-/tmp}"

head_sha=$(git rev-parse HEAD)
if [ "$head_sha" != "$TARGET_SHA" ]; then
  echo "::error::The checked-out commit is not the commit this run is deploying."
  exit 1
fi

# Unique per run and attempt, so a re-run never reuses an earlier build's tag.
tag="c-${TARGET_SHA}-${RUN_ID}-${RUN_ATTEMPT}"
key="${CANDIDATE_S3_PREFIX%/}/${tag}.zip"

echo "$TARGET_SHA" > .release-sha
git archive --format=zip -o "$work/candidate.zip" HEAD
zip -j "$work/candidate.zip" .release-sha
aws s3 cp "$work/candidate.zip" "s3://$S3_BUCKET/$key"

build_id=$(aws codebuild start-build \
  --project-name "$CANDIDATE_CODEBUILD_PROJECT" \
  --source-location-override "$S3_BUCKET/$key" \
  --environment-variables-override "name=IMAGE_TAG,value=$tag,type=PLAINTEXT" \
  --output json | jq -r '.build.id')
echo "Started candidate build: $build_id"
echo "build_id=$build_id" >> "$out"
while true; do
  status=$(aws codebuild batch-get-builds --ids "$build_id" --output json | jq -r '.builds[0].buildStatus')
  echo "Build status: $status"
  case "$status" in
    SUCCEEDED) break ;;
    IN_PROGRESS) sleep 30 ;;
    *) echo "::error::The image build did not succeed ($status)."; exit 1 ;;
  esac
done

digest=$(aws ecr describe-images --repository-name "$CANDIDATE_ECR_REPOSITORY" --image-ids "imageTag=$tag" --output json \
  | jq -r '.imageDetails[0].imageDigest // empty' || true)
case "$digest" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "::error::Could not read the digest of the image that was just built."; exit 1 ;;
esac
{ echo "tag=$tag"; echo "digest=$digest"; } >> "$out"
echo "Built $TARGET_SHA as $digest (candidate only; nothing production pulls has changed)"
