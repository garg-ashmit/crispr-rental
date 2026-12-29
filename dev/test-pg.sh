#!/usr/bin/env bash
# Throwaway PostgreSQL for the integration tests: in memory, no volume, removed when stopped. Also applies the migrations.
#   dev/test-pg.sh        start        dev/test-pg.sh stop
set -euo pipefail
cd "$(dirname "$0")/.."
E=${CONTAINER_ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}
if [ "${1:-start}" = stop ]; then "$E" stop -t 1 rental-test-pg >/dev/null; exit; fi
"$E" container inspect rental-test-pg >/dev/null 2>&1 || "$E" run -d --rm --name rental-test-pg --tmpfs /var/lib/postgresql/data --memory 512m \
  -e POSTGRES_PASSWORD=test -e POSTGRES_DB=rental -p 127.0.0.1:55432:5432 docker.io/library/postgres:17.12-alpine -c fsync=off >/dev/null
until "$E" exec rental-test-pg psql -q -h 127.0.0.1 -U postgres -d rental -c 'SELECT 1' >/dev/null 2>&1; do sleep 0.3; done
export DATABASE_MIGRATE_URL=postgres://postgres:test@127.0.0.1:55432/rental
npm run -s migrate >/dev/null
echo "ready: TEST_DATABASE_URL=$DATABASE_MIGRATE_URL npm test"
