#!/bin/bash
set -e

# ------------------------------
# Always run from script directory
# ------------------------------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# ------------------------------
# Load environment variables
# ------------------------------
ENV_FILE="$SCRIPT_DIR/.env"

if [ -f "$ENV_FILE" ]; then
  echo "🔹 Loading environment variables from $ENV_FILE"
  set -a
  source "$ENV_FILE"
  set +a
else
  echo "⚠️  No .env file found. Using default values."
fi
# ------------------------------
# Default values (safe fallback)
# ------------------------------
: "${REDIS_DIR:=/opt/redis}"
: "${REDIS_USER:=default}"
: "${REDIS_PASSWORD:=StrongRedisPass}"
: "${REDIS_PORT:=6379}"

# ------------------------------
# System update & dependencies
# (NO curl install – avoids conflict)
# ------------------------------
sudo yum update -y
sudo yum install -y docker git

# ------------------------------
# Enable & start Docker
# ------------------------------
sudo systemctl enable docker
sudo systemctl start docker

# Allow ec2-user to use docker
sudo usermod -aG docker ec2-user

# ------------------------------
# Install Docker Compose (safe)
# ------------------------------
if [ ! -f /usr/local/bin/docker-compose ]; then
  sudo curl -L \
    "https://github.com/docker/compose/releases/latest/download/docker-compose-$(uname -s)-$(uname -m)" \
    -o /usr/local/bin/docker-compose
  sudo chmod +x /usr/local/bin/docker-compose
fi

# ------------------------------
# Create Redis directories
# ------------------------------
if [ ! -d "$REDIS_DIR" ]; then
  sudo mkdir -p "$REDIS_DIR"/{data,conf}
  sudo chown -R ec2-user:ec2-user "$REDIS_DIR"
fi

# ------------------------------
# Redis configuration
# ------------------------------
cat > "$REDIS_DIR/conf/redis.conf" <<EOF
bind 0.0.0.0
protected-mode yes

user $REDIS_USER on >$REDIS_PASSWORD allcommands allkeys
requirepass $REDIS_PASSWORD

appendonly yes
save 900 1
save 300 10
save 60 10000

maxmemory 512mb
maxmemory-policy noeviction

logfile ""
port $REDIS_PORT
EOF

# ------------------------------
# Docker Compose file
# ------------------------------
cat > "$REDIS_DIR/docker-compose.yml" <<EOF
version: "3.9"

services:
  redis:
    image: redis:7
    container_name: redis-server
    restart: unless-stopped
    ports:
      - "${REDIS_PORT}:6379"
    volumes:
      - ./data:/data
      - ./conf/redis.conf:/usr/local/etc/redis/redis.conf:ro
    command: ["redis-server", "/usr/local/etc/redis/redis.conf"]
EOF

# ------------------------------
# Start Redis
# ------------------------------
cd "$REDIS_DIR"
/usr/local/bin/docker-compose up -d

# ------------------------------
# Verify
# ------------------------------
sleep 10
docker ps
docker logs redis-server | tail -n 20

# ------------------------------
# Test Redis
# ------------------------------
docker exec redis-server redis-cli -a "$REDIS_PASSWORD" ping || true

# ------------------------------
# Summary
# ------------------------------
echo "=================================================="
echo "✅ Redis deployed successfully!"
echo "Host IP: $(hostname -I | awk '{print $1}')"
echo "Port: $REDIS_PORT"
echo "Username: $REDIS_USER"
echo "Password: $REDIS_PASSWORD"
echo "Data directory: $REDIS_DIR/data"
echo "Config file: $REDIS_DIR/conf/redis.conf"
echo "=================================================="