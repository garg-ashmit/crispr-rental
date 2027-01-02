-- Up Migration
-- W2: external URL for website listings, optional multiplayer server address for game listings, scan timestamp on files, and 7-day trash delay for deleted listings/rentals.
ALTER TABLE listing_versions
  ADD COLUMN IF NOT EXISTS external_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS server_address text NOT NULL DEFAULT '';

ALTER TABLE listing_files
  ADD COLUMN IF NOT EXISTS scanned_at timestamptz;

ALTER TABLE listing_trash
  ADD COLUMN IF NOT EXISTS delete_after timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS listing_trash_due_idx ON listing_trash (delete_after);

-- Down Migration
DROP INDEX IF EXISTS listing_trash_due_idx;
ALTER TABLE listing_trash DROP COLUMN IF EXISTS delete_after;
ALTER TABLE listing_files DROP COLUMN IF EXISTS scanned_at;
ALTER TABLE listing_versions
  DROP COLUMN IF EXISTS server_address,
  DROP COLUMN IF EXISTS external_url;
