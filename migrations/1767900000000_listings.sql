-- Up Migration
-- Websites and games shown to everybody, after a moderator has looked at them.
CREATE TABLE people (
  -- What Crispr One last told us about a member: at the sign-in, and when the stage name changes.
  sub text PRIMARY KEY,
  stage_name text NOT NULL,
  real_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id uuid NOT NULL UNIQUE REFERENCES rentals (id),
  owner_sub text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('website', 'game')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX listings_owner_idx ON listings (owner_sub);

-- Every change is a new version. The published one stays until a moderator has said yes to the next.
CREATE TABLE listing_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Which one is the newer: two can have the same time.
  seq bigint GENERATED ALWAYS AS IDENTITY,
  listing_id uuid NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL,
  category text NOT NULL DEFAULT '',
  players text NOT NULL DEFAULT '',
  systems text NOT NULL DEFAULT '',
  how_to_run text NOT NULL DEFAULT '',
  source_url text NOT NULL DEFAULT '',
  -- Made anew by this service (WebP, 960 x 540), never the file that was sent.
  poster bytea,
  -- draft: files wait for the virus scan. No moderator sees it before.
  state text NOT NULL CHECK (state IN ('draft', 'review', 'published', 'refused', 'replaced')),
  reason text NOT NULL DEFAULT '',
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX listing_one_published_idx ON listing_versions (listing_id) WHERE state = 'published';
CREATE UNIQUE INDEX listing_one_open_idx ON listing_versions (listing_id) WHERE state IN ('draft', 'review');
CREATE INDEX listing_review_idx ON listing_versions (created_at) WHERE state = 'review';

CREATE TABLE listing_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES listing_versions (id) ON DELETE CASCADE,
  name text NOT NULL,
  bytes bigint NOT NULL,
  -- Versions that keep the same file point to the same object.
  object_key text NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'ok', 'infected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX listing_files_version_idx ON listing_files (version_id);
CREATE INDEX listing_files_key_idx ON listing_files (object_key);
CREATE INDEX listing_files_waiting_idx ON listing_files (created_at) WHERE state = 'waiting';
-- Objects nobody points to any more, to be deleted from the storage.
CREATE TABLE listing_trash (object_key text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON people, listings, listing_versions, listing_files, listing_trash TO rental_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rental_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN
    GRANT SELECT ON people, listings, listing_versions, listing_files, listing_trash TO rental_ro;
  END IF;
END $$;

-- Down Migration
DROP TABLE listing_trash, listing_files, listing_versions, listings, people;
