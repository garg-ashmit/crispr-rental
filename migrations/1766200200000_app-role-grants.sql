-- Up Migration
-- Least privilege for the runtime role (deploy/db-init.sh creates rental_app and rental_ro). Append-only tables get no UPDATE/DELETE.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN
    GRANT USAGE ON SCHEMA public, ledger_stub, backend_stub TO rental_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, ledger_stub, backend_stub TO rental_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON audit_log, ledger_calls, pgmigrations FROM rental_app;
    REVOKE INSERT ON pgmigrations FROM rental_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rental_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN
    GRANT USAGE ON SCHEMA public, ledger_stub, backend_stub TO rental_ro;
    GRANT SELECT ON ALL TABLES IN SCHEMA public, ledger_stub, backend_stub TO rental_ro;
    REVOKE SELECT ON sessions, login_flows FROM rental_ro;
  END IF;
END $$;

-- Down Migration
