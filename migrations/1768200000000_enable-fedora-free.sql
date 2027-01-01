-- Re-enable Fedora 44 on the 512 MiB free plan.
-- Measured live on instances (2027-01-02): fedora-44 uses ~24 MiB at boot / ~33 MiB live (less than debian-13, kali, and arch).
-- Up Migration
UPDATE plans SET excluded_images = '{}', updated_at = now() WHERE slug = 'playground-free' AND excluded_images = '{fedora-44}';

-- Down Migration
UPDATE plans SET excluded_images = '{fedora-44}', updated_at = now() WHERE slug = 'playground-free' AND excluded_images = '{}';
