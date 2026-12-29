-- Up Migration
-- Exports need object storage and are off without it: the plans must not promise them. Only the sentence this app wrote itself is changed.
UPDATE plans SET description = replace(description, 'keep your work in git or export it.', 'keep a copy in git or on your own computer.'), updated_at = now()
  WHERE description LIKE '%keep your work in git or export it.%';

-- Down Migration
UPDATE plans SET description = replace(description, 'keep a copy in git or on your own computer.', 'keep your work in git or export it.'), updated_at = now()
  WHERE description LIKE '%keep a copy in git or on your own computer.%';
