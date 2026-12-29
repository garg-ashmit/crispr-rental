-- Up Migration
-- Push to deploy, what admins have to look at, and the short-lived access token for the inbox number. Additive.

-- One row per rental that follows its branch in Campus Git. Apart from "rentals", so that a push never waits for a rental that is being worked on.
CREATE TABLE push_deploys (
  rental_id uuid PRIMARY KEY REFERENCES rentals (id),
  enabled boolean NOT NULL DEFAULT false,
  -- The newest pushed commit that is not at the platform yet, and the one the platform was last told to build.
  pending_commit text,
  deployed_commit text,
  message text NOT NULL DEFAULT '',
  retry_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_deploys_pending_idx ON push_deploys (retry_at) WHERE pending_commit IS NOT NULL;

ALTER TABLE rentals
  -- Since when the platform reports a paid, running rental as failed.
  ADD COLUMN backend_failed_at timestamptz,
  ADD COLUMN delete_requested_at timestamptz;
UPDATE rentals SET delete_requested_at = now() WHERE delete_requested AND state <> 'deleted';

ALTER TABLE sessions ADD COLUMN access_token text, ADD COLUMN access_expires_at timestamptz;

-- Down Migration
ALTER TABLE sessions DROP COLUMN access_token, DROP COLUMN access_expires_at;
ALTER TABLE rentals DROP COLUMN backend_failed_at, DROP COLUMN delete_requested_at;
DROP TABLE push_deploys;
