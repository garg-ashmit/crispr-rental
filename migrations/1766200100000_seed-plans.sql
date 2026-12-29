-- Up Migration
-- First catalogue (data: admins change sizes and prices on the page "Plans"). Token amounts are decided by the ledger
-- rules table; display_tokens_per_period is the estimate we show (1 token per unit until the ledger rules exist).
INSERT INTO plans (slug, backend, name, description, resources, period, ledger_reason, units_per_period, display_tokens_per_period, max_periods, sort_order) VALUES
('static-site', 'hosting', 'Static site hosting', 'A small website served at <name>.apps.example.org. Good for a portfolio or a club page.',
 '{"cpu_millicores": 250, "memory_mib": 128, "storage_gib": 1, "max_processes": 64, "egress_mbps": 5, "extra": {"max_pods": 2, "ephemeral_gib": 1}}',
 'day', 'hosting_rental', 1, 1, 30, 10),
('web-app-small', 'hosting', 'Small web app', 'Run your own web app (any language, built from your Git repository) with a 2 GiB data volume.',
 '{"cpu_millicores": 500, "memory_mib": 512, "storage_gib": 2, "max_processes": 128, "egress_mbps": 10, "extra": {"max_pods": 3, "ephemeral_gib": 2}}',
 'day', 'hosting_rental', 3, 3, 30, 20),
('linux-small', 'linux-instances', 'Small Linux instance', 'An Ubuntu or Debian machine you reach over SSH. 1 CPU, 1 GiB memory, 10 GiB disk.',
 '{"cpu_millicores": 1000, "memory_mib": 1024, "storage_gib": 10, "max_processes": 512, "egress_mbps": 20, "extra": {"instance_type": "container"}}',
 'hour', 'instance_rental', 1, 1, 168, 30),
('linux-medium', 'linux-instances', 'Medium Linux instance', 'More room for builds and labs. 2 CPUs, 2 GiB memory, 20 GiB disk.',
 '{"cpu_millicores": 2000, "memory_mib": 2048, "storage_gib": 20, "max_processes": 1024, "egress_mbps": 20, "extra": {"instance_type": "container"}}',
 'hour', 'instance_rental', 2, 2, 168, 40),
('game-lobby', 'game-lobbies', 'Game lobby', 'A private game server for you and your friends, open for up to four hours at a time.',
 '{"cpu_millicores": 500, "memory_mib": 512, "storage_gib": 1, "max_processes": 128, "egress_mbps": 10, "max_runtime_seconds": 14400}',
 'hour', 'lobby_rental', 1, 1, 4, 50);

-- Down Migration
DELETE FROM plans WHERE slug IN ('static-site', 'web-app-small', 'linux-small', 'linux-medium', 'game-lobby');
