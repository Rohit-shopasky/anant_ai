#!/bin/bash

# Exit on error
set -e

# ================= ENV FIX (CRON SAFE) =================
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin

# ================= CONFIG =================
CONTAINER_NAME="ananta_postgres"
POSTGRES_USER="postgres"

DATABASES=("aukra-prod")

BACKUP_DIR="/opt/pg-backups"

S3_BUCKET="postgress-data-backup"
S3_PATH="postgres-db-backups"
# =========================================

TODAY=$(date +"%Y-%m-%d")

# ✅ FIXED LOG FILE (no permission issue)
LOG_FILE="/home/ec2-user/pg_backup.log"
exec >> "$LOG_FILE" 2>&1

echo "===================================="
echo " PostgreSQL Backup Started"
echo " Date: $(date)"
echo " Upload Folder: s3://$S3_BUCKET/$S3_PATH/$TODAY/"
echo "===================================="

# ✅ Ensure backup dir exists
mkdir -p "$BACKUP_DIR"

# ✅ HARDCODE PATHS (better than which)
DOCKER_CMD="/usr/bin/docker"
AWS_CMD="/usr/bin/aws"

# ================= VALIDATIONS =================
if [ ! -x "$DOCKER_CMD" ]; then
  echo "❌ Docker not found at $DOCKER_CMD"
  exit 1
fi

if [ ! -x "$AWS_CMD" ]; then
  echo "❌ AWS CLI not found at $AWS_CMD"
  exit 1
fi

# ================= BACKUP LOOP =================
for DB in "${DATABASES[@]}"; do

  BACKUP_FILE="$BACKUP_DIR/${DB}.sql"

  echo ""
  echo "🔹 Backing up database: $DB"

  # ✅ Backup using docker
  $DOCKER_CMD exec "$CONTAINER_NAME" \
    pg_dump -U "$POSTGRES_USER" "$DB" \
    > "$BACKUP_FILE"

  if [ ! -f "$BACKUP_FILE" ]; then
    echo "❌ Backup failed for $DB"
    exit 1
  fi

  echo "✅ Local backup created: $BACKUP_FILE"

  echo "☁️ Uploading to S3..."

  $AWS_CMD s3 cp \
    "$BACKUP_FILE" \
    "s3://$S3_BUCKET/$S3_PATH/$TODAY/${DB}.sql"

  echo "✅ Upload successful!"

  # ✅ Cleanup
  rm -f "$BACKUP_FILE"
  echo "🧹 Local backup deleted"

done

# Cleanup folder if empty
rmdir "$BACKUP_DIR" 2>/dev/null || true

echo ""
echo "===================================="
echo " ✅ All DB Backups Uploaded Successfully"
echo "===================================="