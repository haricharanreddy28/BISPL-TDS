#!/usr/bin/env bash
# Backup: PostgreSQL dump plus the application data directory (generated ZIPs, FVU outputs, logs).
# Run from the project directory on the Docker host. Encrypt the archives before copying them off-site.
set -euo pipefail
STAMP=$(date +%Y%m%d-%H%M%S)
DEST="${BACKUP_DIR:-./backups}"
mkdir -p "$DEST"
docker compose exec -T db pg_dump -U barg -Fc barg_tds > "$DEST/db-$STAMP.dump"
tar -C ./data -czf "$DEST/data-$STAMP.tar.gz" .
# Keep the newest 14 backup sets
ls -1t "$DEST"/db-*.dump 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/data-*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
echo "Backup written to $DEST ($STAMP)."
echo "Restore: docker compose exec -T db pg_restore -U barg -d barg_tds --clean < $DEST/db-$STAMP.dump ; then extract data-$STAMP.tar.gz into ./data"
