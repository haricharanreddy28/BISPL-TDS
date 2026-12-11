#!/usr/bin/env bash
# Restore from a backup made by scripts/backup.sh. Stops the app first so no writes race the restore.
# Usage: scripts/restore.sh <db-YYYYMMDD-HHMMSS.dump> <data-YYYYMMDD-HHMMSS.tar.gz>
set -euo pipefail
DUMP="${1:?database dump path}"
DATA="${2:?data archive path}"
read -r -p "This replaces the database and ./data with the backup. Type RESTORE to continue: " CONFIRM
[ "$CONFIRM" = "RESTORE" ] || { echo "Cancelled."; exit 1; }
docker compose stop app
docker compose exec -T db pg_restore -U barg -d barg_tds --clean --if-exists < "$DUMP"
rm -rf ./data && mkdir -p ./data
tar -C ./data -xzf "$DATA"
docker compose start app
echo "Restore complete. Check /api/health and sign in."
