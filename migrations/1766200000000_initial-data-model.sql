-- Up Migration
-- rental-service data model (DATABASES.txt: database "rental"; catalogue, rentals, holds, usage, audit). No token balances live here:
-- tokens are changed only through the Crisper One ledger API. Schema ledger_stub is the LEDGER_MODE=stub stand-in (see RUNBOOK.txt).

CREATE TABLE plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,40}$'),
  backend text NOT NULL CHECK (backend IN ('hosting', 'linux-instances', 'game-lobbies')),
  name text NOT NULL,
  description text NOT NULL,
  -- The plan object, sent to the backend as is
  resources jsonb NOT NULL,
  period text NOT NULL CHECK (period IN ('hour', 'day')),
  ledger_reason text NOT NULL CHECK (ledger_reason IN ('hosting_rental', 'instance_rental', 'lobby_rental')),
  -- ledger quantity per period. The amount per unit is DATA in the ledger rules table; never sent by this app.
  units_per_period integer NOT NULL CHECK (units_per_period > 0),
  -- estimate shown in the catalogue (mirror of the ledger rule; the ledger's answer wins)
  display_tokens_per_period integer NOT NULL CHECK (display_tokens_per_period >= 0),
  max_periods integer NOT NULL CHECK (max_periods > 0),
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rentals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_sub text NOT NULL,
  owner_email text,
  plan_id uuid NOT NULL REFERENCES plans (id),
  backend text NOT NULL,
  label text NOT NULL,
  spec jsonb NOT NULL DEFAULT '{}',
  state text NOT NULL CHECK (state IN ('requested', 'provisioning', 'active', 'expiring', 'stopped', 'failed')),
  token_exempt boolean NOT NULL,
  hold_id text,
  periods_paid integer NOT NULL DEFAULT 0,
  active_until timestamptz,
  backend_state text,
  endpoints jsonb,
  message text,
  stop_reason text,
  stopped_by text,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rentals_owner_idx ON rentals (owner_sub, created_at DESC);
CREATE INDEX rentals_work_idx ON rentals (next_check_at) WHERE state IN ('requested', 'provisioning', 'active', 'expiring');

-- Every ledger call this app made (both modes). In stub mode "amount" is what the ledger WOULD have charged.
CREATE TABLE ledger_calls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rental_id uuid,                -- no foreign key: a hold is taken before the rental row exists
  owner_sub text NOT NULL,
  op text NOT NULL CHECK (op IN ('hold', 'settle', 'release', 'spend')),
  reason text NOT NULL,
  quantity integer NOT NULL,
  idempotency_key text NOT NULL,
  mode text NOT NULL,
  outcome text NOT NULL,
  amount integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_calls_rental_idx ON ledger_calls (rental_id, id);
CREATE INDEX ledger_calls_key_idx ON ledger_calls (idempotency_key);

-- Usage records from the backends' GET /v1/usage.
CREATE TABLE usage_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id uuid NOT NULL REFERENCES rentals (id),
  period_start timestamptz NOT NULL,
  seconds_running bigint NOT NULL DEFAULT 0,
  record jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rental_id, period_start)
);

-- Append-only audit log (DATABASES.txt rule 7 exception).
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_sub text NOT NULL,
  action text NOT NULL,
  rental_id uuid,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_rental_idx ON audit_log (rental_id);
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_calls_append_only BEFORE UPDATE OR DELETE ON ledger_calls FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE outbox (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  type text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  correlation_id uuid,
  data jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON outbox (seq) WHERE sent_at IS NULL;

-- Browser sign-in (OIDC code + PKCE). Only hashes of session ids are stored.
CREATE TABLE login_flows (
  state text PRIMARY KEY,
  code_verifier text NOT NULL,
  nonce text NOT NULL,
  return_to text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  id_hash text PRIMARY KEY,
  sub text NOT NULL,
  email text,
  name text,
  roles text[] NOT NULL DEFAULT '{}',
  mfa boolean NOT NULL DEFAULT false,
  csrf text NOT NULL,
  id_token text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- LEDGER_MODE=stub stand-in. Not a source of truth for tokens; removed once the real ledger is connected.
CREATE SCHEMA ledger_stub;
CREATE TABLE ledger_stub.holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  user_id text NOT NULL,
  reason text NOT NULL,
  amount integer NOT NULL,
  state text NOT NULL CHECK (state IN ('held', 'settled', 'released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ledger_stub.entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  user_id text NOT NULL,
  reason text NOT NULL,
  amount integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- STUB backends (BACKEND_<NAME>_MODE=stub): simulated platform state, kept in Postgres so the app stays stateless.
CREATE SCHEMA backend_stub;
CREATE TABLE backend_stub.rentals (
  rental_id uuid PRIMARY KEY,
  backend text NOT NULL,
  owner_sub text NOT NULL,
  plan jsonb NOT NULL,
  spec jsonb NOT NULL,
  state text NOT NULL,
  ready_at timestamptz NOT NULL,
  running_since timestamptz,
  seconds_running bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP SCHEMA backend_stub CASCADE;
DROP SCHEMA ledger_stub CASCADE;
DROP TABLE sessions, login_flows, outbox, audit_log, usage_records, ledger_calls, rentals, plans;
DROP FUNCTION forbid_change();
