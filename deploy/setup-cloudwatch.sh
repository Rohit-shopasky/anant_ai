#!/bin/bash
# ==============================================================
# CloudWatch Logs Setup Script
# - Checks if CloudWatch agent is installed and configured
# - Creates log groups for each deployment
# - Sets 7-day retention policy
# - Configures automatic log streaming from Docker containers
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
  echo "Loading environment variables from .env"
  set -a
  source .env
  set +a
fi

# Default configuration
: "${APP_NAME:=anantai_app}"
: "${ENVIRONMENT:=production}"
: "${AWS_REGION:=us-east-1}"
: "${LOG_RETENTION_DAYS:=7}"

# Generate deployment ID (timestamp-based)
DEPLOYMENT_ID=$(date +"%Y%m%d-%H%M%S")
LOG_GROUP_NAME="/aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"
DEPLOYMENT_LOG_STREAM="${DEPLOYMENT_ID}"

echo "=================================================="
echo "CloudWatch Logs Setup"
echo "=================================================="
echo "App Name: $APP_NAME"
echo "Environment: $ENVIRONMENT"
echo "AWS Region: $AWS_REGION"
echo "Log Group: $LOG_GROUP_NAME"
echo "Log Stream: $DEPLOYMENT_LOG_STREAM"
echo "Retention: $LOG_RETENTION_DAYS days"
echo "=================================================="

# ------------------------------
# Check AWS CLI installation
# ------------------------------
check_aws_cli() {
  if ! command -v aws &> /dev/null; then
    echo "AWS CLI not found. Installing..."

    # Detect OS
    if [[ "$OSTYPE" == "linux-gnu"* ]]; then
      curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip"
      unzip -q awscliv2.zip
      sudo ./aws/install || ./aws/install --install-dir ~/.local/aws-cli --bin-dir ~/.local/bin
      rm -rf aws awscliv2.zip
    elif [[ "$OSTYPE" == "darwin"* ]]; then
      echo "Please install AWS CLI manually: brew install awscli"
      exit 1
    fi

    echo "AWS CLI installed successfully"
  else
    echo "AWS CLI is already installed ($(aws --version))"
  fi
}

# ------------------------------
# Check IAM permissions
# ------------------------------
check_iam_permissions() {
  echo "Checking IAM permissions..."

  # Try to describe log groups to verify permissions
  if aws logs describe-log-groups --region "$AWS_REGION" --limit 1 &> /dev/null; then
    echo "IAM permissions verified"
    return 0
  else
    echo "ERROR: Insufficient IAM permissions for CloudWatch Logs"
    echo "Required permissions:"
    echo "  - logs:CreateLogGroup"
    echo "  - logs:CreateLogStream"
    echo "  - logs:PutLogEvents"
    echo "  - logs:DescribeLogGroups"
    echo "  - logs:PutRetentionPolicy"
    exit 1
  fi
}

# ------------------------------
# Create or verify log group
# ------------------------------
setup_log_group() {
  echo "Setting up log group: $LOG_GROUP_NAME"

  # Check if log group exists
  if aws logs describe-log-groups \
    --region "$AWS_REGION" \
    --log-group-name-prefix "$LOG_GROUP_NAME" \
    --query "logGroups[?logGroupName=='$LOG_GROUP_NAME'].logGroupName" \
    --output text | grep -q "$LOG_GROUP_NAME"; then

    echo "Log group already exists: $LOG_GROUP_NAME"
  else
    echo "Creating new log group: $LOG_GROUP_NAME"
    aws logs create-log-group \
      --region "$AWS_REGION" \
      --log-group-name "$LOG_GROUP_NAME"

    echo "Log group created successfully"
  fi

  # Set retention policy to 7 days
  echo "Setting retention policy to $LOG_RETENTION_DAYS days..."
  aws logs put-retention-policy \
    --region "$AWS_REGION" \
    --log-group-name "$LOG_GROUP_NAME" \
    --retention-in-days "$LOG_RETENTION_DAYS"

  echo "Retention policy set successfully"
}

# ------------------------------
# Create log stream for this deployment
# ------------------------------
create_log_stream() {
  echo "Creating log stream: $DEPLOYMENT_LOG_STREAM"

  # Check if log stream already exists
  if aws logs describe-log-streams \
    --region "$AWS_REGION" \
    --log-group-name "$LOG_GROUP_NAME" \
    --log-stream-name-prefix "$DEPLOYMENT_LOG_STREAM" \
    --query "logStreams[?logStreamName=='$DEPLOYMENT_LOG_STREAM'].logStreamName" \
    --output text | grep -q "$DEPLOYMENT_LOG_STREAM"; then

    echo "Log stream already exists: $DEPLOYMENT_LOG_STREAM"
  else
    aws logs create-log-stream \
      --region "$AWS_REGION" \
      --log-group-name "$LOG_GROUP_NAME" \
      --log-stream-name "$DEPLOYMENT_LOG_STREAM"

    echo "Log stream created successfully"
  fi
}

# ------------------------------
# Install and configure CloudWatch agent
# ------------------------------
setup_cloudwatch_agent() {
  echo "Setting up CloudWatch agent..."

  # Check if CloudWatch agent is installed
  if ! command -v /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl &> /dev/null; then
    echo "Installing CloudWatch agent..."

    wget -q https://s3.amazonaws.com/amazoncloudwatch-agent/amazon_linux/amd64/latest/amazon-cloudwatch-agent.rpm
    sudo rpm -U ./amazon-cloudwatch-agent.rpm
    rm -f ./amazon-cloudwatch-agent.rpm

    echo "CloudWatch agent installed successfully"
  else
    echo "CloudWatch agent is already installed"
  fi

  # Create CloudWatch agent configuration
  sudo mkdir -p /opt/aws/amazon-cloudwatch-agent/etc/

  cat > /tmp/cloudwatch-config.json <<EOF
{
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          {
            "file_path": "/var/lib/docker/containers/*/*.log",
            "log_group_name": "$LOG_GROUP_NAME",
            "log_stream_name": "{instance_id}-docker",
            "timezone": "UTC"
          },
          {
            "file_path": "/var/log/messages",
            "log_group_name": "$LOG_GROUP_NAME",
            "log_stream_name": "{instance_id}-system",
            "timezone": "UTC"
          }
        ]
      }
    }
  }
}
EOF

  sudo mv /tmp/cloudwatch-config.json /opt/aws/amazon-cloudwatch-agent/etc/cloudwatch-config.json

  # Start CloudWatch agent
  sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
    -a fetch-config \
    -m ec2 \
    -s \
    -c file:/opt/aws/amazon-cloudwatch-agent/etc/cloudwatch-config.json

  echo "CloudWatch agent configured and started"
}

# ------------------------------
# Configure Docker logging driver
# ------------------------------
configure_docker_logging() {
  echo "Configuring Docker logging driver for CloudWatch..."

  # Update docker-compose.yml to use awslogs driver
  # This will be applied on next deployment
  cat > /tmp/docker-logging-config.txt <<EOF

# Add this to your docker-compose.yml service configuration:
#
# logging:
#   driver: awslogs
#   options:
#     awslogs-region: ${AWS_REGION}
#     awslogs-group: ${LOG_GROUP_NAME}
#     awslogs-stream: ${DEPLOYMENT_LOG_STREAM}
#     awslogs-create-group: "true"

EOF

  echo "Docker logging configuration saved to /tmp/docker-logging-config.txt"
}

# ------------------------------
# Create deployment marker log
# ------------------------------
log_deployment() {
  echo "Logging deployment information to CloudWatch..."

  TIMESTAMP=$(date -u +"%s000")
  INSTANCE_ID=$(ec2-metadata --instance-id 2>/dev/null | cut -d " " -f 2 || echo "local")

  # Create a deployment marker message
  MESSAGE=$(cat <<EOF
{
  "deployment_id": "$DEPLOYMENT_ID",
  "timestamp": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "instance_id": "$INSTANCE_ID",
  "app_name": "$APP_NAME",
  "environment": "$ENVIRONMENT",
  "status": "deployment_started"
}
EOF
)

  # Send log event to CloudWatch
  aws logs put-log-events \
    --region "$AWS_REGION" \
    --log-group-name "$LOG_GROUP_NAME" \
    --log-stream-name "$DEPLOYMENT_LOG_STREAM" \
    --log-events timestamp=$TIMESTAMP,message="$MESSAGE" \
    || echo "Warning: Could not send deployment log to CloudWatch"
}

# ------------------------------
# Main execution
# ------------------------------
main() {
  echo "Starting CloudWatch setup..."

  check_aws_cli
  check_iam_permissions
  setup_log_group
  create_log_stream
  setup_cloudwatch_agent
  configure_docker_logging
  log_deployment

  echo ""
  echo "=================================================="
  echo "CloudWatch Logs setup completed successfully!"
  echo "=================================================="
  echo "Log Group: $LOG_GROUP_NAME"
  echo "Log Stream: $DEPLOYMENT_LOG_STREAM"
  echo "Retention: $LOG_RETENTION_DAYS days"
  echo ""
  echo "View logs at:"
  echo "https://console.aws.amazon.com/cloudwatch/home?region=${AWS_REGION}#logsV2:log-groups/log-group/$(echo $LOG_GROUP_NAME | sed 's/\//%252F/g')"
  echo ""
  echo "To view logs in real-time, run:"
  echo "aws logs tail $LOG_GROUP_NAME --follow --region $AWS_REGION"
  echo "=================================================="

  # Save deployment info for reference
  echo "$DEPLOYMENT_ID" > /tmp/last_deployment_id
  echo "$LOG_GROUP_NAME" > /tmp/cloudwatch_log_group
  echo "$DEPLOYMENT_LOG_STREAM" > /tmp/cloudwatch_log_stream
}

# Run main function
main
