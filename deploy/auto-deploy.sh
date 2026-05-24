#!/bin/bash
# ==============================================================
# Automated Deployment Script with CloudWatch Integration
# - Automatically sets up CloudWatch if not configured
# - Deploys application with logging enabled
# - Creates new log streams for each deployment
# ==============================================================

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# ------------------------------
# Configuration
# ------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

cd "$PROJECT_ROOT"

# Load environment variables
if [ -f .env ]; then
  echo -e "${BLUE}📋 Loading environment variables from .env${NC}"
  set -a
  source .env
  set +a
else
  echo -e "${YELLOW}⚠️  No .env file found. Using default values.${NC}"
fi

# Default configuration
: "${APP_NAME:=anantai_app}"
: "${ENVIRONMENT:=production}"
: "${AWS_REGION:=us-east-1}"
: "${LOG_RETENTION_DAYS:=7}"
: "${DOCKER_COMPOSE_FILE:=docker-compose-cloudwatch.yml}"

echo ""
echo "=================================================="
echo -e "${GREEN}🚀 Automated Deployment with CloudWatch${NC}"
echo "=================================================="
echo "App Name: $APP_NAME"
echo "Environment: $ENVIRONMENT"
echo "AWS Region: $AWS_REGION"
echo "Project Root: $PROJECT_ROOT"
echo "=================================================="
echo ""

# ------------------------------
# Step 1: Check CloudWatch Setup
# ------------------------------
check_and_setup_cloudwatch() {
  echo -e "${BLUE}📊 Step 1: Checking CloudWatch configuration...${NC}"

  # Check if CloudWatch was previously set up
  if [ -f /tmp/cloudwatch_log_group ] && [ -f /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl ]; then
    echo -e "${GREEN}✅ CloudWatch is already configured${NC}"
    LOG_GROUP=$(cat /tmp/cloudwatch_log_group)
    echo "   Log Group: $LOG_GROUP"
  else
    echo -e "${YELLOW}⚙️  CloudWatch not configured. Setting up now...${NC}"

    if [ -f "$SCRIPT_DIR/setup-cloudwatch.sh" ]; then
      bash "$SCRIPT_DIR/setup-cloudwatch.sh"
      echo -e "${GREEN}✅ CloudWatch setup completed${NC}"
    else
      echo -e "${RED}❌ ERROR: setup-cloudwatch.sh not found at $SCRIPT_DIR${NC}"
      exit 1
    fi
  fi
  echo ""
}

# ------------------------------
# Step 2: Prepare Docker Compose
# ------------------------------
prepare_docker_compose() {
  echo -e "${BLUE}🐳 Step 2: Preparing Docker Compose configuration...${NC}"

  # Get current hostname for log stream naming
  CURRENT_HOSTNAME=$(hostname)
  DEPLOYMENT_ID=$(date +"%Y%m%d-%H%M%S")

  # Create a temporary docker-compose file with resolved variables
  cat > /tmp/docker-compose-deployment.yml <<EOF
services:
  app:
    build: .
    container_name: ${APP_NAME}
    image: ${APP_NAME}:latest
    restart: always
    ports:
      - "80:3000"
    env_file:
      - .env

    environment:
      - DEPLOYMENT_ID=${DEPLOYMENT_ID}
      - HOSTNAME=${CURRENT_HOSTNAME}

    volumes:
      - ./logs:/usr/src/app/logs

    # CloudWatch Logs configuration
    logging:
      driver: awslogs
      options:
        awslogs-region: "${AWS_REGION}"
        awslogs-group: "/aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"
        awslogs-stream: "deployment-${DEPLOYMENT_ID}"
        awslogs-create-group: "true"
EOF

  echo -e "${GREEN}✅ Docker Compose configuration prepared${NC}"
  echo "   Container: ${APP_NAME}"
  echo "   Deployment ID: ${DEPLOYMENT_ID}"
  echo "   Log Stream: deployment-${DEPLOYMENT_ID}"
  echo ""

  # Save deployment ID for later reference
  echo "$DEPLOYMENT_ID" > /tmp/last_deployment_id
}

# ------------------------------
# Step 3: Stop existing containers
# ------------------------------
stop_existing_containers() {
  echo -e "${BLUE}🛑 Step 3: Stopping existing containers...${NC}"

  if docker ps -a | grep -q "$APP_NAME"; then
    docker-compose down 2>/dev/null || docker stop "$APP_NAME" 2>/dev/null || true
    docker rm "$APP_NAME" 2>/dev/null || true
    echo -e "${GREEN}✅ Existing containers stopped${NC}"
  else
    echo -e "${YELLOW}ℹ️  No existing containers found${NC}"
  fi
  echo ""
}

# ------------------------------
# Step 4: Build and deploy
# ------------------------------
build_and_deploy() {
  echo -e "${BLUE}🔨 Step 4: Building and deploying application...${NC}"

  # Build and start containers
  docker-compose -f /tmp/docker-compose-deployment.yml up -d --build

  if [ $? -eq 0 ]; then
    echo -e "${GREEN}✅ Application deployed successfully${NC}"
  else
    echo -e "${RED}❌ Deployment failed${NC}"
    exit 1
  fi
  echo ""
}

# ------------------------------
# Step 5: Verify deployment
# ------------------------------
verify_deployment() {
  echo -e "${BLUE}🔍 Step 5: Verifying deployment...${NC}"

  # Wait a few seconds for container to start
  sleep 5

  # Check if container is running
  if docker ps | grep -q "$APP_NAME"; then
    echo -e "${GREEN}✅ Container is running${NC}"

    # Show container status
    docker ps --filter "name=$APP_NAME" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

    # Show recent logs
    echo ""
    echo -e "${BLUE}📄 Recent logs:${NC}"
    docker logs --tail 20 "$APP_NAME" 2>/dev/null || echo "Logs not yet available"
  else
    echo -e "${RED}❌ Container is not running${NC}"
    echo "Checking container logs..."
    docker logs "$APP_NAME" 2>/dev/null || echo "No logs available"
    exit 1
  fi
  echo ""
}

# ------------------------------
# Step 6: Log deployment to CloudWatch
# ------------------------------
log_to_cloudwatch() {
  echo -e "${BLUE}📊 Step 6: Logging deployment to CloudWatch...${NC}"

  DEPLOYMENT_ID=$(cat /tmp/last_deployment_id)
  LOG_GROUP="/aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"
  TIMESTAMP=$(date -u +"%s000")
  INSTANCE_ID=$(ec2-metadata --instance-id 2>/dev/null | cut -d " " -f 2 || echo "local")

  # Create deployment message
  MESSAGE=$(cat <<EOF
{
  "event": "deployment_completed",
  "deployment_id": "$DEPLOYMENT_ID",
  "timestamp": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "instance_id": "$INSTANCE_ID",
  "app_name": "$APP_NAME",
  "environment": "$ENVIRONMENT",
  "container_status": "running"
}
EOF
)

  # Try to send to CloudWatch
  if command -v aws &> /dev/null; then
    aws logs put-log-events \
      --region "$AWS_REGION" \
      --log-group-name "$LOG_GROUP" \
      --log-stream-name "deployment-$DEPLOYMENT_ID" \
      --log-events timestamp=$TIMESTAMP,message="$MESSAGE" \
      2>/dev/null && echo -e "${GREEN}✅ Deployment logged to CloudWatch${NC}" || echo -e "${YELLOW}⚠️  Could not log to CloudWatch (logs will still stream from container)${NC}"
  else
    echo -e "${YELLOW}⚠️  AWS CLI not available, skipping CloudWatch logging${NC}"
  fi
  echo ""
}

# ------------------------------
# Step 7: Display summary
# ------------------------------
display_summary() {
  DEPLOYMENT_ID=$(cat /tmp/last_deployment_id)
  LOG_GROUP="/aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"

  echo ""
  echo "=================================================="
  echo -e "${GREEN}✅ DEPLOYMENT COMPLETED SUCCESSFULLY${NC}"
  echo "=================================================="
  echo ""
  echo "📦 Application: $APP_NAME"
  echo "🌍 Environment: $ENVIRONMENT"
  echo "🆔 Deployment ID: $DEPLOYMENT_ID"
  echo "🐳 Container: $(docker ps --filter "name=$APP_NAME" --format "{{.Names}}")"
  echo "🔗 Port: 80 -> 3000"
  echo ""
  echo "📊 CloudWatch Logs:"
  echo "   Log Group: $LOG_GROUP"
  echo "   Log Stream: deployment-$DEPLOYMENT_ID"
  echo ""
  echo "🔍 View logs:"
  echo "   Local:     docker logs -f $APP_NAME"
  echo "   CloudWatch: $SCRIPT_DIR/view-cloudwatch-logs.sh --follow"
  echo ""
  echo "🌐 AWS Console:"
  echo "   https://console.aws.amazon.com/cloudwatch/home?region=${AWS_REGION}#logsV2:log-groups/log-group/$(echo $LOG_GROUP | sed 's/\//%252F/g')"
  echo ""
  echo "=================================================="
}

# ------------------------------
# Error handling
# ------------------------------
error_handler() {
  echo ""
  echo -e "${RED}=================================================="
  echo "❌ DEPLOYMENT FAILED"
  echo "==================================================${NC}"
  echo ""
  echo "Check logs for details:"
  echo "  docker logs $APP_NAME"
  echo ""
  exit 1
}

trap error_handler ERR

# ------------------------------
# Main execution
# ------------------------------
main() {
  check_and_setup_cloudwatch
  prepare_docker_compose
  stop_existing_containers
  build_and_deploy
  verify_deployment
  log_to_cloudwatch
  display_summary
}

# Run main function
main
