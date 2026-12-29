#!/usr/bin/env bash
# New random passwords for all four database roles, in the database and in .env, then a restart. Prints none of them.
set -euo pipefail
cd "$(dirname "$0")"
. ./lib.sh
umask 077
tmp="$(mktemp ./.env.XXXXXX)"; trap 'rm -f "$tmp"' EXIT
cp .env "$tmp"
sql=""
while read -r role key; do
  pw=$(openssl rand -hex 24)
  sql+="ALTER ROLE $role PASSWORD '$pw';"
  sed -i "s/^$key=.*/$key=$pw/" "$tmp"
done <<'L'
postgres POSTGRES_PASSWORD
rental_migrate RENTAL_MIGRATE_PASSWORD
rental_app RENTAL_APP_PASSWORD
rental_ro RENTAL_RO_PASSWORD
L
printf 'BEGIN;%sCOMMIT;' "$sql" | PSQL -q          # through standard input: never on a command line
mv "$tmp" .env; trap - EXIT
C up -d --no-build app
for _ in $(seq 1 45); do curl -fsS "$(url /readyz)" >/dev/null 2>&1 && { echo "new database passwords in use"; exit 0; }; sleep 2; done
echo "the app is not ready: $COMPOSE -p $P logs app" >&2; exit 1
