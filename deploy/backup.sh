#!/usr/bin/env bash
# Dump of the database "rental" into BACKUP_DIR (default ../backups next to deploy), mode 600, read back before it counts. Keeps KEEP_DAYS (7).
# The database is everything this app keeps. Sessions are left out: people sign in again. The dump holds user ids and e-mail addresses.
#   ./backup.sh        every night: systemd/rental-service-backup.timer (02:20). Copy ../backups to another machine as well
set -euo pipefail
cd "$(dirname "$0")"
. ./lib.sh
DIR="${BACKUP_DIR:-../backups}"
umask 077; mkdir -p "$DIR"
f="$DIR/rental-$(date +%Y%m%d-%H%M%S).pgdump"
trap 'rm -f "$f.part"' EXIT
C exec -T db pg_dump -U postgres -Fc --exclude-table-data=public.sessions --exclude-table-data=public.login_flows rental </dev/null > "$f.part"
tables=$(C exec -T db pg_restore -l < "$f.part" | grep -c ' TABLE DATA ' || true)
[ "$tables" -ge 15 ] || { echo "backup: only $tables tables in the dump, not kept" >&2; exit 1; }
mv "$f.part" "$f"
find "$DIR" -maxdepth 1 -type f -name 'rental-*.pgdump' -mtime +"${KEEP_DAYS:-7}" -delete
echo "backup ok: $f ($(du -h "$f" | cut -f1), $tables tables)"
