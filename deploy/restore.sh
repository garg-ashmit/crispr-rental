#!/usr/bin/env bash
# REPLACES the database "rental" with a dump of backup.sh, then migrates it to this version and starts the app.
#   ./restore.sh <dump> --yes        Works on an empty machine after up.sh.
# The dump goes into a new database first; only when all of it is in does it take the place of the old one. The old one stays as
# "rental_before_restore" until the next restore. To go back: stop the app, rename the two databases, start the app.
set -euo pipefail
cd "$(dirname "$0")"
. ./lib.sh
dump="${1:?usage: restore.sh <dump> --yes}"
[ -s "$dump" ] || { echo "restore: no such dump" >&2; exit 2; }
[ "${2:-}" = --yes ] || { echo "restore: this replaces all data of rental-service. Repeat with --yes" >&2; exit 2; }
sql() { PSQL -qtA -c "$1" </dev/null; }
sql 'DROP DATABASE IF EXISTS rental_new WITH (FORCE)'
C exec -T db sh /docker-entrypoint-initdb.d/10-init.sh database rental_new </dev/null >/dev/null
# The extension belongs to the superuser and is already there; everything else is made by, and belongs to, the migration role.
# shellcheck disable=SC2016  # $r belongs to the shell in the container
C exec -T db sh -c 'umask 077; cat > /tmp/d && pg_restore -l /tmp/d | grep -v " EXTENSION " > /tmp/l &&
  pg_restore -U postgres --exit-on-error --single-transaction --no-owner --role=rental_migrate -L /tmp/l -d rental_new /tmp/d; r=$?; rm -f /tmp/d /tmp/l; exit $r' < "$dump" \
  || { sql 'DROP DATABASE IF EXISTS rental_new WITH (FORCE)'; echo "restore: this dump cannot be read to its end. Nothing was changed" >&2; exit 1; }
C stop app
if [ "$(sql "SELECT 1 FROM pg_database WHERE datname = 'rental'")" = 1 ]; then
  sql 'DROP DATABASE IF EXISTS rental_before_restore WITH (FORCE)'
  sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'rental'" >/dev/null
  sql 'ALTER DATABASE rental RENAME TO rental_before_restore'
fi
sql 'ALTER DATABASE rental_new RENAME TO rental'
C run --rm -T migrate </dev/null
C up -d --no-build app
for _ in $(seq 1 45); do curl -fsS "$(url /readyz)" >/dev/null 2>&1 && { echo "restored and ready"; exit 0; }; sleep 2; done
echo "restore: the data is back, but the app is not ready: $COMPOSE -p $P logs app" >&2; exit 1
