-- Up Migration
-- How many reminders "your data will be deleted" were sent since the rental stopped (3 days before, 1 day before).
ALTER TABLE rentals ADD COLUMN deletion_notices integer NOT NULL DEFAULT 0;
-- Stopped rentals used to wake up only at the end; now they also wake up for the reminders.
UPDATE rentals SET next_check_at = now() WHERE state IN ('stopped', 'failed') AND delete_after IS NOT NULL;
-- The domain of student sites is a setting (APPS_DOMAIN), so no text names it. "Room" is the word game-lobbies uses.
UPDATE plans SET description = replace(description, 'A small website served at <name>.apps.example.org.', 'A small website with its own address.'), updated_at = now() WHERE slug = 'static-site';
UPDATE plans SET name = 'Private game room', description = 'A private game room for you and your friends, open for up to four hours at a time.', updated_at = now()
  WHERE slug = 'game-lobby' AND name = 'Game lobby';

-- Down Migration
ALTER TABLE rentals DROP COLUMN deletion_notices;
