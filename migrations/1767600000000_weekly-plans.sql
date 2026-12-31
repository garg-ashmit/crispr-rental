-- Up Migration
-- Plans by the week. Sizes, prices, hours and limits are data: admins change them on the page "Plans" or through the admin API.
ALTER TABLE plans DROP CONSTRAINT plans_period_check, DROP CONSTRAINT plans_units_per_period_check;
ALTER TABLE plans
  ADD CONSTRAINT plans_period_check CHECK (period IN ('hour', 'day', 'week')),
  -- 0 units: a free plan. The ledger is never asked for it.
  ADD CONSTRAINT plans_units_per_period_check CHECK (units_per_period >= 0),
  -- Linux: running hours in one calendar week. NULL: not limited.
  ADD COLUMN weekly_hours integer CHECK (weekly_hours > 0),
  -- Systems this plan is too small for.
  ADD COLUMN excluded_images text[] NOT NULL DEFAULT '{}';
ALTER TABLE rentals DROP CONSTRAINT rentals_period_check;
ALTER TABLE rentals
  ADD CONSTRAINT rentals_period_check CHECK (period IN ('hour', 'day', 'week')),
  -- What the member rented it as. A website and a game server are the same thing for the platform.
  ADD COLUMN kind text CHECK (kind IN ('website', 'game', 'linux', 'room')),
  ADD COLUMN weekly_hours integer;
UPDATE rentals SET kind = CASE backend WHEN 'hosting' THEN 'website' WHEN 'linux-instances' THEN 'linux' ELSE 'room' END;
ALTER TABLE rentals ALTER COLUMN kind SET NOT NULL;
ALTER TABLE billing_periods DROP CONSTRAINT billing_periods_units_check;
ALTER TABLE billing_periods ADD CONSTRAINT billing_periods_units_check CHECK (units >= 0);

-- The first catalogue is no longer offered. What is rented on it runs to its end on the agreed terms.
UPDATE plans SET active = false, updated_at = now() WHERE slug IN ('static-site', 'web-app-small', 'linux-small', 'linux-medium', 'game-lobby');

INSERT INTO plans (slug, backend, name, description, resources, period, ledger_reason, units_per_period, display_tokens_per_period, max_periods, weekly_hours, excluded_images, sort_order) VALUES
('host-free', 'hosting', 'Free', 'Static websites and portfolios',
 '{"cpu_millicores": 250, "memory_mib": 128, "storage_gib": 1, "max_processes": 64, "egress_mbps": 5, "extra": {"max_pods": 2, "ephemeral_gib": 1}}', 'week', 'hosting_rental', 0, 0, 1, NULL, '{}', 110),
('host-small', 'hosting', 'Small', 'Light Node.js and Python applications',
 '{"cpu_millicores": 500, "memory_mib": 256, "storage_gib": 1, "max_processes": 128, "egress_mbps": 10, "extra": {"max_pods": 3, "ephemeral_gib": 2, "database_mib": 128}}', 'week', 'hosting_rental', 1, 1, 1, NULL, '{}', 120),
('host-medium', 'hosting', 'Medium', 'Applications with accounts, small game servers',
 '{"cpu_millicores": 500, "memory_mib": 512, "storage_gib": 2, "max_processes": 128, "egress_mbps": 10, "extra": {"max_pods": 3, "ephemeral_gib": 2, "database_mib": 256}}', 'week', 'hosting_rental', 2, 2, 1, NULL, '{}', 130),
('host-large', 'hosting', 'Large', 'High-traffic applications and multiplayer games',
 '{"cpu_millicores": 1000, "memory_mib": 1024, "storage_gib": 5, "max_processes": 256, "egress_mbps": 10, "extra": {"max_pods": 3, "ephemeral_gib": 2, "database_mib": 512}}', 'week', 'hosting_rental', 4, 4, 1, NULL, '{}', 140),
('playground-free', 'linux-instances', 'Free', 'Command line, Git and small programs',
 '{"cpu_millicores": 500, "memory_mib": 512, "storage_gib": 5, "max_processes": 512, "egress_mbps": 20, "extra": {"instance_type": "container"}}', 'week', 'instance_rental', 0, 0, 1, 7, '{fedora-44}', 210),
('playground-small', 'linux-instances', 'Small', 'General development',
 '{"cpu_millicores": 1000, "memory_mib": 1024, "storage_gib": 10, "max_processes": 512, "egress_mbps": 20, "extra": {"instance_type": "container"}}', 'week', 'instance_rental', 4, 4, 1, 20, '{}', 220),
('playground-medium', 'linux-instances', 'Medium', 'Memory-intensive programs',
 '{"cpu_millicores": 1000, "memory_mib": 2048, "storage_gib": 15, "max_processes": 1024, "egress_mbps": 20, "extra": {"instance_type": "container"}}', 'week', 'instance_rental', 6, 6, 1, 20, '{}', 230),
('playground-large', 'linux-instances', 'Large', 'Compiling and heavier workloads',
 '{"cpu_millicores": 2000, "memory_mib": 2048, "storage_gib": 20, "max_processes": 1024, "egress_mbps": 20, "extra": {"instance_type": "container"}}', 'week', 'instance_rental', 8, 8, 1, 20, '{}', 240);

-- Down Migration
-- Refuses while something is rented on a weekly plan: taking the plans away would lose what members paid for.
DELETE FROM plans WHERE slug LIKE 'host-%' OR slug LIKE 'playground-%';
UPDATE plans SET active = true WHERE slug IN ('static-site', 'web-app-small', 'linux-small', 'linux-medium', 'game-lobby');
ALTER TABLE billing_periods DROP CONSTRAINT billing_periods_units_check;
ALTER TABLE billing_periods ADD CONSTRAINT billing_periods_units_check CHECK (units > 0);
ALTER TABLE rentals DROP COLUMN kind, DROP COLUMN weekly_hours, DROP CONSTRAINT rentals_period_check;
ALTER TABLE rentals ADD CONSTRAINT rentals_period_check CHECK (period IN ('hour', 'day'));
ALTER TABLE plans DROP COLUMN weekly_hours, DROP COLUMN excluded_images, DROP CONSTRAINT plans_period_check, DROP CONSTRAINT plans_units_per_period_check;
ALTER TABLE plans ADD CONSTRAINT plans_period_check CHECK (period IN ('hour', 'day')), ADD CONSTRAINT plans_units_per_period_check CHECK (units_per_period > 0);
