-- Up Migration
-- Running hours per calendar week, pausing, places per service and the queue for them.
ALTER TABLE rentals
  -- Paused: still rented and still a place of the member's three, but nothing runs.
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN pause_reason text CHECK (pause_reason IN ('member', 'hours', 'idle')),
  -- Since when it runs without a break; for the minutes the platform has not reported yet.
  ADD COLUMN running_since timestamptz,
  -- The week whose notices were sent, and how many (60 and 10 minutes left).
  ADD COLUMN hours_week timestamptz,
  ADD COLUMN hours_notices integer NOT NULL DEFAULT 0;

-- Free hours belong to the person ("free:<user id>"), so a new free machine does not bring new hours. Paid ones belong to the rental ("rental:<id>").
CREATE TABLE running_hours (
  scope text NOT NULL,
  week_start timestamptz NOT NULL,
  owner_sub text NOT NULL,
  seconds bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, week_start)
);
CREATE INDEX running_hours_owner_idx ON running_hours (owner_sub, week_start DESC);

-- places NULL: the platform alone decides when it is full. paid_only: this many of the places are never given to a free plan.
CREATE TABLE service_places (
  backend text PRIMARY KEY CHECK (backend IN ('hosting', 'linux-instances', 'game-lobbies')),
  places integer CHECK (places >= 0),
  paid_only integer NOT NULL DEFAULT 0 CHECK (paid_only >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO service_places (backend, places, paid_only) VALUES ('hosting', NULL, 0), ('linux-instances', 15, 5), ('game-lobbies', NULL, 0);

CREATE TABLE queue_entries (
  -- Becomes the id of the rental, so that a turn can start only one.
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  backend text NOT NULL,
  owner_sub text NOT NULL,
  owner_email text,
  roles text[] NOT NULL,
  plan_id uuid REFERENCES plans (id),
  -- What was ordered. Never values of variables: they are not stored in this app.
  input jsonb NOT NULL DEFAULT '{}',
  label text NOT NULL,
  -- Set when somebody waits to resume a paused machine.
  rental_id uuid REFERENCES rentals (id),
  free boolean NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'offered', 'done', 'missed', 'left', 'failed')),
  message text NOT NULL DEFAULT '',
  offered_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX queue_one_place_idx ON queue_entries (owner_sub, backend) WHERE state IN ('waiting', 'offered');
CREATE INDEX queue_waiting_idx ON queue_entries (backend, seq) WHERE state IN ('waiting', 'offered');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON running_hours, service_places, queue_entries TO rental_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rental_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rental_ro') THEN
    GRANT SELECT ON running_hours, service_places, queue_entries TO rental_ro;
  END IF;
END $$;

-- Down Migration
DROP TABLE queue_entries, service_places, running_hours;
ALTER TABLE rentals DROP COLUMN paused_at, DROP COLUMN pause_reason, DROP COLUMN running_since, DROP COLUMN hours_week, DROP COLUMN hours_notices;
