#!/bin/bash
# ==============================================================
# CloudWatch Logs Viewer Script
# - View logs from CloudWatch in real-time or historical
# - Filter by time range or deployment
# ==============================================================

set -e

# Get script directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_ROOT"

# ------------------------------
# Configuration
# ------------------------------
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

: "${APP_NAME:=anantai_app}"
: "${ENVIRONMENT:=production}"
: "${AWS_REGION:=us-east-1}"
LOG_GROUP_NAME="/aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"

# ------------------------------
# Function to display usage
# ------------------------------
usage() {
  cat <<EOF
Usage: $0 [OPTIONS]

Options:
  -f, --follow          Follow log output (tail -f behavior)
  -s, --since DURATION  Show logs since duration ago (e.g., 1h, 30m, 2d)
  -l, --limit NUMBER    Limit number of log lines (default: 100)
  -d, --deployment ID   Show logs for specific deployment ID
  -g, --group NAME      Override log group name
  -h, --help            Show this help message

Examples:
  $0 --follow                    # Tail logs in real-time
  $0 --since 1h                  # Show logs from last hour
  $0 --limit 50                  # Show last 50 log lines
  $0 --deployment 20250126-143000  # Show logs for specific deployment

EOF
  exit 0
}

# ------------------------------
# Parse command line arguments
# ------------------------------
FOLLOW=false
SINCE=""
LIMIT=100
DEPLOYMENT_ID=""

while [[ $# -gt 0 ]]; do
  case $1 in
    -f|--follow)
      FOLLOW=true
      shift
      ;;
    -s|--since)
      SINCE="$2"
      shift 2
      ;;
    -l|--limit)
      LIMIT="$2"
      shift 2
      ;;
    -d|--deployment)
      DEPLOYMENT_ID="$2"
      shift 2
      ;;
    -g|--group)
      LOG_GROUP_NAME="$2"
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "Unknown option: $1"
      usage
      ;;
  esac
done

# ------------------------------
# Check if AWS CLI is installed
# ------------------------------
if ! command -v aws &> /dev/null; then
  echo "ERROR: AWS CLI is not installed"
  echo "Run ./setup-cloudwatch.sh first to install and configure"
  exit 1
fi

# ------------------------------
# View logs
# ------------------------------
echo "=================================================="
echo "CloudWatch Logs Viewer"
echo "=================================================="
echo "Log Group: $LOG_GROUP_NAME"
echo "Region: $AWS_REGION"
if [ -n "$DEPLOYMENT_ID" ]; then
  echo "Deployment: $DEPLOYMENT_ID"
fi
echo "=================================================="
echo ""

# Build the AWS logs command
CMD="aws logs tail \"$LOG_GROUP_NAME\" --region \"$AWS_REGION\""

if [ "$FOLLOW" = true ]; then
  CMD="$CMD --follow"
fi

if [ -n "$SINCE" ]; then
  CMD="$CMD --since $SINCE"
fi

if [ -n "$DEPLOYMENT_ID" ]; then
  CMD="$CMD --log-stream-names \"$DEPLOYMENT_ID\""
fi

if [ "$FOLLOW" = false ]; then
  CMD="$CMD --format short"
fi

# Execute the command
if [ "$FOLLOW" = false ]; then
  eval $CMD | head -n $LIMIT
else
  eval $CMD
fi

echo ""
echo "=================================================="
echo "To view in AWS Console:"
echo "https://console.aws.amazon.com/cloudwatch/home?region=${AWS_REGION}#logsV2:log-groups/log-group/$(echo $LOG_GROUP_NAME | sed 's/\//%252F/g')"
echo "=================================================="
