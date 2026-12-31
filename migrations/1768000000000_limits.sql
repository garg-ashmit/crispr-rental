-- Up Migration
-- Limits an admin changed. A name without a row has the value of the settings file.
CREATE TABLE app_limits (
  name text PRIMARY KEY CHECK (name IN ('max_rentals', 'creates_per_hour', 'cpu_millicores', 'memory_mib', 'storage_gib')),
  value integer NOT NULL CHECK (value >= 0),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- When the person really proved who they are (auth_time of the sign-in). Before something important it must be a few minutes old at most.
ALTER TABLE sessions ADD COLUMN auth_at timestamptz;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN GRANT SELECT, INSERT, UPDATE, DELETE ON app_limits TO rental_app; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN GRANT SELECT ON app_limits TO rental_ro; END IF;
END $$;

-- Down Migration
ALTER TABLE sessions DROP COLUMN auth_at;
DROP TABLE app_limits;
