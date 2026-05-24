#!/bin/bash

set -e

# ========= CONFIG =========
SRC_URI=""
DEST_URI=""

DB_NAME="anant-ai-prod"

BACKUP_DIR="mongo-backup"
DATE=$(date +"%Y-%m-%d-%H-%M")
DUMP_PATH="$BACKUP_DIR/$DATE"
LOG_FILE="$BACKUP_DIR/sync-$DATE.log"
# ==========================

log() {
  echo "$1" | tee -a "$LOG_FILE"
}

mkdir -p "$DUMP_PATH"

log "MongoDB Sync Started: $(date)"
log "Source: $SRC_URI/$DB_NAME"
log "Destination: $DEST_URI"
log "==============================="

# Get all collection names from source
COLLECTIONS=$(mongosh "$SRC_URI/$DB_NAME" --quiet --eval "db.getCollectionNames().join('\n')")

if [ -z "$COLLECTIONS" ]; then
  log "ERROR: No collections found in source database"
  exit 1
fi

TOTAL_SYNCED=0
TOTAL_SKIPPED=0
TOTAL_COLLECTIONS=0

for COLLECTION in $COLLECTIONS; do
  # Skip system collections
  if [[ "$COLLECTION" == system.* ]]; then
    continue
  fi

  TOTAL_COLLECTIONS=$((TOTAL_COLLECTIONS + 1))

  # Get counts from both source and destination
  SRC_COUNT=$(mongosh "$SRC_URI/$DB_NAME" --quiet --eval "db.getCollection('$COLLECTION').countDocuments()")
  DEST_COUNT=$(mongosh "$DEST_URI" --quiet --eval "db.getCollection('$COLLECTION').countDocuments()" 2>/dev/null || echo "0")

  log ""
  log "Collection: $COLLECTION (source: $SRC_COUNT, dest: $DEST_COUNT)"

  if [ "$SRC_COUNT" -eq "$DEST_COUNT" ] 2>/dev/null; then
    log "  SKIP - counts match ($SRC_COUNT)"
    TOTAL_SKIPPED=$((TOTAL_SKIPPED + 1))
    continue
  fi

  # Find IDs that exist in source but not in destination
  # Export source IDs
  SRC_IDS_FILE="$DUMP_PATH/${COLLECTION}_src_ids.json"
  DEST_IDS_FILE="$DUMP_PATH/${COLLECTION}_dest_ids.json"
  MISSING_IDS_FILE="$DUMP_PATH/${COLLECTION}_missing_ids.json"

  mongosh "$SRC_URI/$DB_NAME" --quiet --eval "
    const ids = db.getCollection('$COLLECTION').find({}, {_id: 1}).toArray().map(d => d._id.toString());
    print(JSON.stringify(ids));
  " > "$SRC_IDS_FILE"

  mongosh "$DEST_URI" --quiet --eval "
    const ids = db.getCollection('$COLLECTION').find({}, {_id: 1}).toArray().map(d => d._id.toString());
    print(JSON.stringify(ids));
  " > "$DEST_IDS_FILE" 2>/dev/null || echo "[]" > "$DEST_IDS_FILE"

  # Find missing IDs using node (available where mongosh is installed)
  MISSING_COUNT=$(node -e "
    const src = JSON.parse(require('fs').readFileSync('$SRC_IDS_FILE', 'utf8'));
    const dest = new Set(JSON.parse(require('fs').readFileSync('$DEST_IDS_FILE', 'utf8')));
    const missing = src.filter(id => !dest.has(id));
    require('fs').writeFileSync('$MISSING_IDS_FILE', JSON.stringify(missing));
    console.log(missing.length);
  ")

  if [ "$MISSING_COUNT" -eq "0" ] 2>/dev/null; then
    log "  SKIP - no missing documents (counts differ but all IDs present)"
    TOTAL_SKIPPED=$((TOTAL_SKIPPED + 1))
    continue
  fi

  log "  SYNCING $MISSING_COUNT missing documents..."

  # Insert missing documents in batches using mongosh
  mongosh "$SRC_URI/$DB_NAME" --quiet --eval "
    const missing = JSON.parse(require('fs').readFileSync('$MISSING_IDS_FILE', 'utf8'));
    const oids = missing.map(id => {
      try { return ObjectId(id); } catch(e) { return id; }
    });

    const BATCH_SIZE = 500;
    let inserted = 0;

    for (let i = 0; i < oids.length; i += BATCH_SIZE) {
      const batch = oids.slice(i, i + BATCH_SIZE);
      const docs = db.getCollection('$COLLECTION').find({ _id: { \$in: batch } }).toArray();

      if (docs.length > 0) {
        // Connect to dest and insert
        const destConn = Mongo('$DEST_URI');
        const destDb = destConn.getDB('$DB_NAME');
        try {
          destDb.getCollection('$COLLECTION').insertMany(docs, { ordered: false });
          inserted += docs.length;
        } catch(e) {
          // ordered:false continues on duplicate key errors
          const nInserted = docs.length - (e.writeErrors ? e.writeErrors.length : 0);
          inserted += nInserted;
          print('  Batch had ' + (e.writeErrors ? e.writeErrors.length : 0) + ' duplicates (skipped)');
        }
      }
    }
    print('  Inserted: ' + inserted);
  "

  TOTAL_SYNCED=$((TOTAL_SYNCED + MISSING_COUNT))

  # Clean up temp files for this collection
  rm -f "$SRC_IDS_FILE" "$DEST_IDS_FILE" "$MISSING_IDS_FILE"
done

log ""
log "==============================="
log "Sync Summary:"
log "  Collections checked: $TOTAL_COLLECTIONS"
log "  Collections skipped (already in sync): $TOTAL_SKIPPED"
log "  Total documents synced: $TOTAL_SYNCED"
log "==============================="
log "MongoDB Sync Completed: $(date)"

# Cleanup
rm -rf "$DUMP_PATH"

log "Done!"
