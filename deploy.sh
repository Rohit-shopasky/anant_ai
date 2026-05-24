#!/bin/bash
# ==============================================================
# Pre-Deployment CloudWatch Setup Hook
# Automatically runs before your Docker commands
# ==============================================================

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Load environment
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

: "${AWS_REGION:=us-east-1}"
: "${APP_NAME:=anantai_app}"
: "${ENVIRONMENT:=production}"
: "${LOG_RETENTION_DAYS:=7}"

LOG_GROUP="/aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"

echo "=================================================="
echo "CloudWatch Pre-Deployment Check"
echo "=================================================="

# Check if CloudWatch is already set up
if [ -f /tmp/cloudwatch_log_group ] && command -v aws &> /dev/null; then
  echo "✅ CloudWatch already configured"
  echo "   Log Group: $LOG_GROUP"
  echo ""
else
  echo "⚙️  Setting up CloudWatch for first time..."
  echo ""

  if [ -f "$SCRIPT_DIR/deploy/setup-cloudwatch.sh" ]; then
    bash "$SCRIPT_DIR/deploy/setup-cloudwatch.sh"
  else
    echo "⚠️  CloudWatch setup script not found"
    echo "   Logs will still work if IAM permissions are set"
  fi
fi

echo "=================================================="
echo "Ready to deploy! You can now run your Docker commands:"
echo ""
echo "  docker-compose up -d --build"
echo "  # or"
echo "  docker-compose down && docker-compose up -d"
echo ""
echo "After deployment, view logs:"
echo "  ./deploy/view-cloudwatch-logs.sh --follow"
echo "=================================================="
