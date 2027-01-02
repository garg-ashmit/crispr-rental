-- Up Migration
-- W3: automatic restriction metadata on rentals and admin-managed blocked people list.
ALTER TABLE rentals
  ADD COLUMN IF NOT EXISTS restricted jsonb;

ALTER TABLE abuse_reports DROP CONSTRAINT IF EXISTS abuse_reports_category_check;
ALTER TABLE abuse_reports ADD CONSTRAINT abuse_reports_category_check CHECK (category IN ('phishing', 'malware', 'harassment', 'copyright', 'mining', 'spam', 'other', 'automatic'));

CREATE TABLE IF NOT EXISTS blocked_people (
  owner_sub text PRIMARY KEY,
  reason text NOT NULL,
  blocked_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON blocked_people TO rental_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN
    GRANT SELECT ON blocked_people TO rental_ro;
  END IF;
END $$;

-- Down Migration
DROP TABLE IF EXISTS blocked_people;
ALTER TABLE rentals DROP COLUMN IF EXISTS restricted;
