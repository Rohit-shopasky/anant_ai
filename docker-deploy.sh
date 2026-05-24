#!/bin/bash
# ==============================================================
# Docker Deployment with Auto CloudWatch Setup
# Use this instead of running docker-compose directly
# ==============================================================

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Colors
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
NC='\033[0m'

# Load environment
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

: "${AWS_REGION:=us-east-1}"
: "${APP_NAME:=anantai_app}"
: "${ENVIRONMENT:=production}"

echo ""
echo -e "${BLUE}=================================================="
echo "Docker Deployment with CloudWatch"
echo -e "==================================================${NC}"
echo ""

# Step 1: Setup CloudWatch if needed
echo -e "${BLUE}📊 Step 1: Checking CloudWatch...${NC}"
if [ -f /tmp/cloudwatch_log_group ] && command -v aws &> /dev/null; then
  echo -e "${GREEN}✅ CloudWatch already configured${NC}"
else
  echo -e "${YELLOW}⚙️  Setting up CloudWatch...${NC}"
  if [ -f "$SCRIPT_DIR/deploy/setup-cloudwatch.sh" ]; then
    bash "$SCRIPT_DIR/deploy/setup-cloudwatch.sh"
  else
    echo -e "${YELLOW}⚠️  Setup script not found, continuing anyway...${NC}"
  fi
fi
echo ""

# Step 2: Run your Docker commands
echo -e "${BLUE}🐳 Step 2: Deploying with Docker Compose...${NC}"

# Stop existing containers
if docker ps -a | grep -q "$APP_NAME"; then
  echo "Stopping existing containers..."
  docker-compose down
fi

# Build and start
echo "Building and starting containers..."
docker-compose up -d --build

if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Deployment successful${NC}"
else
  echo -e "${RED}❌ Deployment failed${NC}"
  exit 1
fi
echo ""

# Step 3: Verify
echo -e "${BLUE}🔍 Step 3: Verifying deployment...${NC}"
sleep 3

if docker ps | grep -q "$APP_NAME"; then
  echo -e "${GREEN}✅ Container is running${NC}"
  docker ps --filter "name=$APP_NAME" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
  echo ""

  echo -e "${BLUE}📄 Recent logs:${NC}"
  docker logs --tail 15 "$APP_NAME" 2>/dev/null || echo "Logs not yet available"
else
  echo -e "${RED}❌ Container is not running${NC}"
  exit 1
fi
echo ""

# Step 4: Show summary
DEPLOYMENT_ID=$(date +"%Y%m%d-%H%M%S")
echo ""
echo -e "${GREEN}=================================================="
echo "✅ DEPLOYMENT COMPLETED"
echo "==================================================${NC}"
echo ""
echo "📦 Application: $APP_NAME"
echo "🌍 Environment: $ENVIRONMENT"
echo "🆔 Deployment: $DEPLOYMENT_ID"
echo ""
echo "📊 CloudWatch Logs:"
echo "   Log Group: /aws/ec2/docker/${APP_NAME}/${ENVIRONMENT}"
echo ""
echo "🔍 View logs:"
echo "   Local:      docker logs -f $APP_NAME"
echo "   CloudWatch: ./deploy/view-cloudwatch-logs.sh --follow"
echo ""
echo "🌐 AWS Console:"
echo "   https://console.aws.amazon.com/cloudwatch/home?region=${AWS_REGION}#logsV2:log-groups"
echo ""
echo "=================================================="
