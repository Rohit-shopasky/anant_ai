#!/bin/bash
# ==============================================================
# Deployment Test Script
# Quick validation of all CloudWatch deployment components
# ==============================================================

set -e

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

echo ""
echo "=================================================="
echo -e "${BLUE}CloudWatch Deployment Test Suite${NC}"
echo "=================================================="
echo ""

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_ROOT"

ERRORS=0

# Test 1: Check if .env file exists
echo -e "${BLUE}[1/10]${NC} Checking .env configuration..."
if [ -f .env ]; then
  if grep -q "APP_NAME" .env && grep -q "AWS_REGION" .env && grep -q "ENVIRONMENT" .env; then
    echo -e "${GREEN}✓${NC} .env file configured correctly"
  else
    echo -e "${YELLOW}⚠${NC} .env missing CloudWatch variables"
    echo "  Add: APP_NAME, AWS_REGION, ENVIRONMENT, LOG_RETENTION_DAYS"
    ERRORS=$((ERRORS + 1))
  fi
else
  echo -e "${RED}✗${NC} .env file not found"
  ERRORS=$((ERRORS + 1))
fi

# Test 2: Check script permissions
echo -e "${BLUE}[2/10]${NC} Checking script permissions..."
if [ -x "$SCRIPT_DIR/auto-deploy.sh" ] && \
   [ -x "$SCRIPT_DIR/setup-cloudwatch.sh" ] && \
   [ -x "$SCRIPT_DIR/view-cloudwatch-logs.sh" ]; then
  echo -e "${GREEN}✓${NC} All scripts are executable"
else
  echo -e "${YELLOW}⚠${NC} Some scripts not executable, fixing..."
  chmod +x "$SCRIPT_DIR/auto-deploy.sh"
  chmod +x "$SCRIPT_DIR/setup-cloudwatch.sh"
  chmod +x "$SCRIPT_DIR/view-cloudwatch-logs.sh"
  echo -e "${GREEN}✓${NC} Permissions fixed"
fi

# Test 3: Validate script syntax
echo -e "${BLUE}[3/10]${NC} Validating bash script syntax..."
if bash -n "$SCRIPT_DIR/auto-deploy.sh" && \
   bash -n "$SCRIPT_DIR/setup-cloudwatch.sh" && \
   bash -n "$SCRIPT_DIR/view-cloudwatch-logs.sh"; then
  echo -e "${GREEN}✓${NC} All scripts have valid syntax"
else
  echo -e "${RED}✗${NC} Script syntax errors detected"
  ERRORS=$((ERRORS + 1))
fi

# Test 4: Check Dockerfile exists
echo -e "${BLUE}[4/10]${NC} Checking Dockerfile..."
if [ -f Dockerfile ]; then
  echo -e "${GREEN}✓${NC} Dockerfile found"
else
  echo -e "${RED}✗${NC} Dockerfile not found"
  ERRORS=$((ERRORS + 1))
fi

# Test 5: Check docker-compose files
echo -e "${BLUE}[5/10]${NC} Checking docker-compose files..."
if [ -f docker-compose.yml ] && [ -f docker-compose-cloudwatch.yml ]; then
  echo -e "${GREEN}✓${NC} Both docker-compose files found"
else
  echo -e "${RED}✗${NC} Missing docker-compose files"
  ERRORS=$((ERRORS + 1))
fi

# Test 6: Check GitHub Actions workflow
echo -e "${BLUE}[6/10]${NC} Checking GitHub Actions workflow..."
if [ -f .github/workflows/deploy.yml ]; then
  if grep -q "auto-deploy.sh" .github/workflows/deploy.yml; then
    echo -e "${GREEN}✓${NC} GitHub Actions configured for auto-deploy"
  else
    echo -e "${YELLOW}⚠${NC} GitHub Actions may not use auto-deploy"
    ERRORS=$((ERRORS + 1))
  fi
else
  echo -e "${YELLOW}⚠${NC} GitHub Actions workflow not found"
fi

# Test 7: Check Docker installation
echo -e "${BLUE}[7/10]${NC} Checking Docker installation..."
if command -v docker &> /dev/null; then
  DOCKER_VERSION=$(docker --version)
  echo -e "${GREEN}✓${NC} Docker installed: $DOCKER_VERSION"
else
  echo -e "${YELLOW}⚠${NC} Docker not installed (required on EC2)"
fi

# Test 8: Check AWS CLI
echo -e "${BLUE}[8/10]${NC} Checking AWS CLI..."
if command -v aws &> /dev/null; then
  AWS_VERSION=$(aws --version 2>&1 | head -n1)
  echo -e "${GREEN}✓${NC} AWS CLI installed: $AWS_VERSION"

  # Test AWS credentials
  if aws sts get-caller-identity &> /dev/null; then
    echo -e "${GREEN}✓${NC} AWS credentials configured"
  else
    echo -e "${YELLOW}⚠${NC} AWS credentials not configured or no permissions"
  fi
else
  echo -e "${YELLOW}⚠${NC} AWS CLI not installed (will be auto-installed)"
fi

# Test 9: Check logs directory
echo -e "${BLUE}[9/10]${NC} Checking logs directory..."
if [ -d logs ]; then
  echo -e "${GREEN}✓${NC} Logs directory exists"
else
  echo -e "${YELLOW}⚠${NC} Logs directory missing, creating..."
  mkdir -p logs
  echo -e "${GREEN}✓${NC} Logs directory created"
fi

# Test 10: Check CloudWatch IAM permissions
echo -e "${BLUE}[10/10]${NC} Checking CloudWatch permissions..."
if command -v aws &> /dev/null; then
  if aws logs describe-log-groups --region ${AWS_REGION:-us-east-1} --limit 1 &> /dev/null; then
    echo -e "${GREEN}✓${NC} CloudWatch permissions OK"
  else
    echo -e "${YELLOW}⚠${NC} CloudWatch permissions may be missing"
    echo "  Required: logs:CreateLogGroup, logs:CreateLogStream, logs:PutLogEvents"
  fi
else
  echo -e "${YELLOW}⚠${NC} Skipping (AWS CLI not installed)"
fi

# Summary
echo ""
echo "=================================================="
if [ $ERRORS -eq 0 ]; then
  echo -e "${GREEN}✅ All tests passed!${NC}"
  echo ""
  echo "Your deployment is ready. To deploy, run:"
  echo -e "  ${BLUE}bash deploy/auto-deploy.sh${NC}"
  echo ""
  echo "Or push to development branch for GitHub Actions deployment:"
  echo -e "  ${BLUE}git push origin development${NC}"
else
  echo -e "${YELLOW}⚠ $ERRORS warning(s) found${NC}"
  echo ""
  echo "Review warnings above before deploying."
  echo "Most warnings will auto-resolve during deployment."
fi
echo "=================================================="
echo ""

exit 0
