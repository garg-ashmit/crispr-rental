-- Up Migration
-- The Linux platform says which systems it has, so the plan must not name two of them. Only the sentence this app wrote itself is changed.
UPDATE plans SET description = replace(description, 'An Ubuntu or Debian machine you reach over SSH.', 'Your own Linux machine, reached over SSH. You choose the system.'), updated_at = now()
  WHERE description LIKE '%An Ubuntu or Debian machine you reach over SSH.%';

-- User ids that may rent although this row is paused. Emptied when the row is opened again.
ALTER TABLE controls ADD COLUMN allowed_subs text[] NOT NULL DEFAULT '{}';

-- Down Migration
ALTER TABLE controls DROP COLUMN allowed_subs;
UPDATE plans SET description = replace(description, 'Your own Linux machine, reached over SSH. You choose the system.', 'An Ubuntu or Debian machine you reach over SSH.'), updated_at = now()
  WHERE description LIKE '%Your own Linux machine, reached over SSH. You choose the system.%';
