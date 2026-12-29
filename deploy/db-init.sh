#!/bin/sh
# Runs once on an empty data directory. Three roles, so that the running app can do less than a migration:
#   rental_migrate  owns the schema, runs migrations (job)       rental_app  runtime, DML only (no UPDATE/DELETE on append-only tables)
#   rental_ro       read-only (admins, replicas)
# With the arguments "database NAME" it only makes another empty database (restore.sh); the roles and passwords stay.
set -eu
DB="${2:-rental}"
psqlx() { psql -v ON_ERROR_STOP=1 --username postgres "$@"; }
if [ "${1:-}" != database ]; then
psqlx <<SQL
CREATE ROLE rental_migrate LOGIN PASSWORD '${RENTAL_MIGRATE_PASSWORD}';
CREATE ROLE rental_app     LOGIN PASSWORD '${RENTAL_APP_PASSWORD}';
CREATE ROLE rental_ro      LOGIN PASSWORD '${RENTAL_RO_PASSWORD}';
SQL
fi
psqlx <<SQL
CREATE DATABASE $DB OWNER rental_migrate ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
REVOKE ALL ON DATABASE $DB FROM PUBLIC;
GRANT CONNECT ON DATABASE $DB TO rental_app, rental_ro;
SQL
psqlx -d "$DB" <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO rental_migrate;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
SQL
# A dump brings the rights of every table with it. Default rights would be added to them: more than the dump says.
[ "${1:-}" = database ] || psqlx -d "$DB" <<SQL
ALTER DEFAULT PRIVILEGES FOR ROLE rental_migrate GRANT USAGE ON SCHEMAS TO rental_app, rental_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE rental_migrate GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rental_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rental_migrate GRANT SELECT ON TABLES TO rental_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE rental_migrate GRANT USAGE, SELECT ON SEQUENCES TO rental_app;
SQL
echo "database $DB ready"
