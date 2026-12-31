-- Up Migration
-- The end of a week: stop, last copy, 7 days, gone. In the 7 days the copy can be downloaded, deleted, or put into a new rental.
ALTER TABLE rentals
  -- The data is gone from the platform, but its last copy can be used until then. What was ordered stays with it, for a new start.
  ADD COLUMN kept_until timestamptz,
  -- The member wants the copies gone too.
  ADD COLUMN purge_copy boolean NOT NULL DEFAULT false,
  -- Filled from this copy when it is created (the platform's export id), and the rental it came from.
  ADD COLUMN restore_from text,
  ADD COLUMN restored_rental uuid REFERENCES rentals (id);
CREATE INDEX rentals_kept_idx ON rentals (kept_until) WHERE kept_until IS NOT NULL;
CREATE INDEX rentals_purge_idx ON rentals (id) WHERE purge_copy;
CREATE INDEX rentals_restored_idx ON rentals (restored_rental) WHERE restored_rental IS NOT NULL;
ALTER TABLE rental_exports DROP CONSTRAINT rental_exports_state_check;
ALTER TABLE rental_exports ADD CONSTRAINT rental_exports_state_check CHECK (state IN ('running', 'ready', 'failed', 'empty', 'deleted'));

-- Down Migration
UPDATE rental_exports SET state = 'failed' WHERE state = 'deleted';
ALTER TABLE rental_exports DROP CONSTRAINT rental_exports_state_check;
ALTER TABLE rental_exports ADD CONSTRAINT rental_exports_state_check CHECK (state IN ('running', 'ready', 'failed', 'empty'));
ALTER TABLE rentals DROP COLUMN kept_until, DROP COLUMN purge_copy, DROP COLUMN restore_from, DROP COLUMN restored_rental;
