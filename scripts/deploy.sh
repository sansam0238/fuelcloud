#!/usr/bin/env bash
# One command to build, deploy and publish FuelCloud on AWS.
#   First time:   ./scripts/deploy.sh          (asks a few questions, saves answers to samconfig.toml)
#   Later:        ./scripts/deploy.sh          (re-deploys code + website)
set -euo pipefail
cd "$(dirname "$0")/.."
STACK="${STACK:-fuelcloud}"
REGION="${AWS_REGION:-ap-south-1}"

echo "▶ 1/4 Building (sam build)…"
sam build

echo "▶ 2/4 Deploying infrastructure (CloudFormation)…"
if [ -f samconfig.toml ]; then
  sam deploy
else
  sam deploy --guided --stack-name "$STACK" --region "$REGION" --capabilities CAPABILITY_IAM
fi

out() { aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
BUCKET="$(out BucketName)"; DIST="$(out DistributionId)"; URL="$(out WebsiteUrl)"

echo "▶ 3/4 Uploading the website to S3 (s3://$BUCKET/web/)…"
rm -rf .web && mkdir -p .web/lib
cp src/public/index.html .web/index.html
cp src/lib/dipchart.mjs .web/lib/dipchart.js
cp src/public/sample-register.jpg .web/sample-register.jpg
aws s3 sync .web "s3://$BUCKET/web/" --delete --region "$REGION" --cache-control "max-age=60"

echo "▶ 4/4 Refreshing the CDN (CloudFront invalidation)…"
aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/*" --query "Invalidation.Id" --output text

VM="$(out VmUrl)"
if [ -n "$VM" ] && [ "$VM" != "None" ]; then
  echo "▶ EC2 comparison VM: uploading the app bundle (the VM builds the Docker image itself)…"
  tar --exclude node_modules -czf .web/app.tgz Dockerfile package.json src local
  aws s3 cp .web/app.tgz "s3://$BUCKET/vm/app.tgz" --region "$REGION"
  echo "   VM (ready in ~3 minutes): $VM"
fi

echo
echo "✅ FuelCloud is live:  $URL"
echo "   (a brand-new CloudFront site can take ~5 minutes to start answering)"
echo "   Create logins:  ./scripts/create-users.sh"
