#!/usr/bin/env bash
# גיבוי יומי של ההודעות, הקבצים והחיבור. שומר 7 גיבויים אחרונים ב-/root/backups.
set -euo pipefail
DEST=/root/backups
mkdir -p "$DEST"
VOL=$(docker volume inspect -f '{{ .Mountpoint }}' deploy_wa-data)
STAMP=$(date +%F)
sqlite3 "$VOL/db.sqlite" ".backup '$DEST/db-$STAMP.sqlite'"
tar -czf "$DEST/files-$STAMP.tar.gz" -C "$VOL" media auth
ls -1t "$DEST"/db-*.sqlite | tail -n +8 | xargs -r rm --
ls -1t "$DEST"/files-*.tar.gz | tail -n +8 | xargs -r rm --
