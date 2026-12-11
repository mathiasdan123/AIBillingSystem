#!/usr/bin/env bash
#
# Builds the image once for a run that has the demo stage on, and reports
# the digest of what was built. Every later stage of the run (demo
# migration, demo service, production) is checked against that digest.
#
# Same chain as the production job's own build steps: archive with the
# commit embedded -> S3 -> CodeBuild.
#
# Inputs (environment): TARGET_SHA, S3_BUCKET, S3_KEY, CODEBUILD_PROJECT,
#   ECR_REPOSITORY, IMAGE_TAG
# Outputs (GITHUB_OUTPUT): build_id, digest
set -euo pipefail

: "${TARGET_SHA:?}" "${S3_BUCKET:?}" "${S3_KEY:?}" "${CODEBUILD_PROJECT:?}" "${ECR_REPOSITORY:?}" "${IMAGE_TAG:?}"
out="${GITHUB_OUTPUT:-/dev/null}"
work="${RUNNER_TEMP:-/tmp}"

head_sha=$(git rev-parse HEAD)
if [ "$head_sha" != "$TARGET_SHA" ]; then
  echo "::error::The checked-out commit is not the commit this run is deploying."
  exit 1
fi

echo "$TARGET_SHA" > .release-sha
git archive --format=zip -o "$work/source.zip" HEAD
zip -j "$work/source.zip" .release-sha
aws s3 cp "$work/source.zip" "s3://$S3_BUCKET/$S3_KEY"

build_id=$(aws codebuild start-build --project-name "$CODEBUILD_PROJECT" --output json | jq -r '.build.id')
echo "Started CodeBuild: $build_id"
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

digest=$(aws ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids "imageTag=$IMAGE_TAG" --output json \
  | jq -r '.imageDetails[0].imageDigest // empty')
case "$digest" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "::error::Could not read the digest of the image that was just built."; exit 1 ;;
esac
echo "digest=$digest" >> "$out"
echo "Built $TARGET_SHA as $digest"
