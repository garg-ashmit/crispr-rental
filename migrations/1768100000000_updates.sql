-- Up Migration
-- Hosting looks into the repository by itself. What it says about it is kept for the page, and which failed commit the member was told about.
ALTER TABLE rentals ADD COLUMN update_info jsonb, ADD COLUMN update_notified text;
-- The first way, signed messages of a Git server of our own, is gone together with that server.
DROP TABLE push_deploys;

-- Down Migration
CREATE TABLE push_deploys (
  rental_id uuid PRIMARY KEY REFERENCES rentals (id),
  enabled boolean NOT NULL DEFAULT false,
  pending_commit text,
  deployed_commit text,
  message text NOT NULL DEFAULT '',
  retry_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_deploys_pending_idx ON push_deploys (retry_at) WHERE pending_commit IS NOT NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN GRANT SELECT, INSERT, UPDATE, DELETE ON push_deploys TO rental_app; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN GRANT SELECT ON push_deploys TO rental_ro; END IF;
END $$;
ALTER TABLE rentals DROP COLUMN update_info, DROP COLUMN update_notified;
