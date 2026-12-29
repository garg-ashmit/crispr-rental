-- Up Migration
-- Billing per period (one ledger hold at a time, settled by usage), metering cursor, grace/delete/export, kill switches, abuse reports.
-- Additive: columns of the first model (hold_id, periods_paid) stay until a later release removes them.

ALTER TABLE rentals DROP CONSTRAINT rentals_state_check;
ALTER TABLE rentals ADD CONSTRAINT rentals_state_check
  CHECK (state IN ('requested', 'provisioning', 'active', 'expiring', 'stopped', 'failed', 'deleted'));

ALTER TABLE rentals
  -- The terms the member agreed to. A later catalogue change never changes a running rental. NULL: read from the plan (old rows).
  ADD COLUMN period text CHECK (period IN ('hour', 'day')),
  ADD COLUMN units_per_period integer,
  ADD COLUMN price_per_period integer,
  ADD COLUMN ledger_reason text,
  ADD COLUMN max_periods integer,
  ADD COLUMN resources jsonb,
  -- periods_planned: runs until this many periods were used; periods_used: periods that really started. Both only grow.
  ADD COLUMN periods_planned integer NOT NULL DEFAULT 1,
  ADD COLUMN periods_used integer NOT NULL DEFAULT 0,
  ADD COLUMN run_first_period integer NOT NULL DEFAULT 0,
  ADD COLUMN pending_op text NOT NULL DEFAULT 'create' CHECK (pending_op IN ('create', 'resume')),
  ADD COLUMN provision_started_at timestamptz,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN stopped_at timestamptz,
  ADD COLUMN grace_until timestamptz,
  ADD COLUMN delete_after timestamptz,
  ADD COLUMN delete_requested boolean NOT NULL DEFAULT false,
  ADD COLUMN deleted_at timestamptz,
  -- Seconds the platform reported as running and that no settled period has used up yet.
  ADD COLUMN unbilled_seconds bigint NOT NULL DEFAULT 0,
  ADD COLUMN backend_checked_at timestamptz,
  -- A stop is recorded first and carried out by the engine, so it survives a platform outage. {by, actor, reason, lock}
  ADD COLUMN stop_requested_at timestamptz,
  ADD COLUMN stop_request jsonb,
  -- Stopped by an admin: the member can neither resume nor delete it, and it is not deleted automatically.
  ADD COLUMN admin_locked boolean NOT NULL DEFAULT false,
  -- Names only. Values go straight to the backend and are never stored here.
  ADD COLUMN env_names text[] NOT NULL DEFAULT '{}',
  -- Site name. Stays claimed while the data exists.
  ADD COLUMN claim_name text;

UPDATE rentals r SET period = p.period, units_per_period = p.units_per_period, price_per_period = p.display_tokens_per_period,
    ledger_reason = p.ledger_reason, max_periods = p.max_periods, resources = p.resources,
    periods_planned = greatest(r.periods_paid, 1), periods_used = CASE WHEN r.active_until IS NULL THEN 0 ELSE r.periods_paid END,
    started_at = CASE WHEN r.active_until IS NULL THEN NULL ELSE r.created_at END
  FROM plans p WHERE p.id = r.plan_id;
UPDATE rentals r SET claim_name = r.spec->>'app'
  WHERE r.id IN (SELECT DISTINCT ON (spec->>'app') id FROM rentals WHERE backend = 'hosting' AND state <> 'failed'
                  ORDER BY spec->>'app', (state IN ('requested', 'provisioning', 'active', 'expiring')) DESC, created_at DESC);
CREATE UNIQUE INDEX rentals_claim_idx ON rentals (claim_name) WHERE claim_name IS NOT NULL;

CREATE TABLE billing_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id uuid NOT NULL REFERENCES rentals (id),
  n integer NOT NULL CHECK (n > 0),
  units integer NOT NULL CHECK (units > 0),
  -- held: tokens reserved. free: outside the token system. closing: the quantity is fixed, the ledger still has to be told.
  -- written_off: the ledger refused for good (for example an expired hold and an empty balance).
  state text NOT NULL CHECK (state IN ('held', 'free', 'closing', 'settled', 'released', 'written_off')),
  hold_id text,
  hold_expires_at timestamptz,
  started_at timestamptz,
  ends_at timestamptz,
  closed_at timestamptz,
  seconds_billed bigint,
  quantity integer,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rental_id, n)
);
CREATE INDEX billing_periods_closing_idx ON billing_periods (next_attempt_at) WHERE state = 'closing';

-- Rentals of the first model: already charged for their whole time, so they simply run to the end of it.
INSERT INTO billing_periods (rental_id, n, units, state, started_at, ends_at, closed_at)
  SELECT id, 1, greatest(units_per_period * periods_paid, 1), 'settled', created_at, active_until, now() FROM rentals WHERE active_until IS NOT NULL;
UPDATE ledger_stub.holds SET state = 'released', updated_at = now()
  WHERE state = 'held' AND id::text IN (SELECT hold_id FROM rentals WHERE state IN ('requested', 'provisioning'));
UPDATE rentals SET state = 'failed', message = 'Please rent this again: the rental service was updated while it was being prepared.', updated_at = now()
  WHERE state IN ('requested', 'provisioning');
UPDATE rentals SET next_check_at = now() + interval '3 days', delete_after = now() + interval '3 days' WHERE state = 'failed';
UPDATE rentals SET next_check_at = now() + interval '14 days', delete_after = now() + interval '14 days', stopped_at = updated_at WHERE state = 'stopped';

DROP INDEX rentals_work_idx;
CREATE INDEX rentals_work_idx ON rentals (next_check_at) WHERE state <> 'deleted';

-- Metering: the backend's own clock. "until" of one answer is "since" of the next question.
CREATE TABLE usage_cursors (
  backend text PRIMARY KEY,
  until timestamptz NOT NULL,
  last_ok_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE usage_records ADD COLUMN period_end timestamptz;
CREATE INDEX usage_records_age_idx ON usage_records (created_at);

CREATE TABLE rental_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id uuid NOT NULL REFERENCES rentals (id),
  backend_export_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('running', 'ready', 'failed', 'empty')),
  message text NOT NULL DEFAULT '',
  bucket text,
  object_key text,
  bytes bigint,
  requested_by text NOT NULL,
  finished_at timestamptz,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rental_exports_rental_idx ON rental_exports (rental_id, created_at DESC);
CREATE UNIQUE INDEX rental_exports_one_running_idx ON rental_exports (rental_id) WHERE state = 'running';

-- Kill switches. Row "*" is everything. paused = no new rentals and no resume.
CREATE TABLE controls (
  scope text PRIMARY KEY CHECK (scope IN ('*', 'hosting', 'linux-instances', 'game-lobbies')),
  paused boolean NOT NULL DEFAULT false,
  reason text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO controls (scope) VALUES ('*'), ('hosting'), ('linux-instances'), ('game-lobbies');

CREATE TABLE abuse_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id uuid REFERENCES rentals (id),
  target text NOT NULL,
  category text NOT NULL CHECK (category IN ('phishing', 'malware', 'harassment', 'copyright', 'mining', 'spam', 'other')),
  detail text NOT NULL,
  reporter_sub text,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'dismissed')),
  handled_by text,
  resolution text,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX abuse_reports_open_idx ON abuse_reports (created_at) WHERE state = 'open';
CREATE INDEX abuse_reports_reporter_idx ON abuse_reports (reporter_sub, created_at);

-- Events are delivered at least once: an id is handled once.
CREATE TABLE processed_events (
  id uuid PRIMARY KEY,
  type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Stub ledger: holds expire after 24 hours like the real ones. Stub backends: real usage windows.
ALTER TABLE ledger_stub.holds ADD COLUMN expires_at timestamptz;
CREATE TABLE backend_stub.runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rental_id uuid NOT NULL REFERENCES backend_stub.rentals (rental_id),
  started_at timestamptz NOT NULL,
  ended_at timestamptz
);
CREATE INDEX runs_rental_idx ON backend_stub.runs (rental_id);
INSERT INTO backend_stub.runs (rental_id, started_at) SELECT rental_id, running_since FROM backend_stub.rentals WHERE running_since IS NOT NULL;

-- Catalogue corrections: game lobbies are private web-game lobbies, and nothing students rent is backed up.
UPDATE plans SET description = 'A private lobby for a web game with your friends, open for up to four hours at a time.', updated_at = now() WHERE slug = 'game-lobby';
UPDATE plans SET resources = jsonb_set(resources, '{extra,database_mib}', '256'), description = 'Run your own web app (any language, built from your Git repository) with a 2 GiB data volume and a small PostgreSQL database.', updated_at = now()
  WHERE slug = 'web-app-small';
UPDATE plans SET description = description || ' Not backed up: keep your work in git or export it.', updated_at = now() WHERE backend IN ('linux-instances', 'hosting');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, ledger_stub, backend_stub TO rental_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON audit_log, ledger_calls, pgmigrations FROM rental_app;
    REVOKE INSERT ON pgmigrations FROM rental_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, backend_stub TO rental_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN
    GRANT SELECT ON ALL TABLES IN SCHEMA public, ledger_stub, backend_stub TO rental_ro;
    REVOKE SELECT ON sessions, login_flows FROM rental_ro;
  END IF;
END $$;

-- Down Migration
DROP TABLE backend_stub.runs, processed_events, abuse_reports, controls, rental_exports, usage_cursors, billing_periods;
ALTER TABLE ledger_stub.holds DROP COLUMN expires_at;
DROP INDEX usage_records_age_idx;
ALTER TABLE usage_records DROP COLUMN period_end;
DROP INDEX rentals_claim_idx, rentals_work_idx;
UPDATE rentals SET state = 'stopped' WHERE state = 'deleted';
ALTER TABLE rentals DROP CONSTRAINT rentals_state_check;
ALTER TABLE rentals ADD CONSTRAINT rentals_state_check CHECK (state IN ('requested', 'provisioning', 'active', 'expiring', 'stopped', 'failed'));
CREATE INDEX rentals_work_idx ON rentals (next_check_at) WHERE state IN ('requested', 'provisioning', 'active', 'expiring');
ALTER TABLE rentals DROP COLUMN period, DROP COLUMN units_per_period, DROP COLUMN price_per_period, DROP COLUMN ledger_reason, DROP COLUMN max_periods,
  DROP COLUMN resources, DROP COLUMN periods_planned, DROP COLUMN periods_used, DROP COLUMN run_first_period, DROP COLUMN pending_op,
  DROP COLUMN provision_started_at, DROP COLUMN started_at, DROP COLUMN stopped_at, DROP COLUMN grace_until, DROP COLUMN delete_after,
  DROP COLUMN delete_requested, DROP COLUMN deleted_at, DROP COLUMN unbilled_seconds, DROP COLUMN backend_checked_at, DROP COLUMN stop_requested_at,
  DROP COLUMN stop_request, DROP COLUMN admin_locked, DROP COLUMN env_names, DROP COLUMN claim_name;
