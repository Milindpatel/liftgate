-- btree_gist lets an exclusion constraint combine equality on layer_key with range overlap on slot.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE layers (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  salt        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE metrics (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  event_name  text NOT NULL,
  aggregation text NOT NULL CHECK (aggregation IN ('conversion', 'count', 'sum')),
  direction   text NOT NULL CHECK (direction IN ('increase', 'decrease')),
  -- Per-unit winsorization cap: one whale should not decide an experiment.
  cap         double precision CHECK (cap > 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE experiments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key            text NOT NULL UNIQUE,
  name           text NOT NULL,
  hypothesis     text NOT NULL,
  layer_key      text NOT NULL REFERENCES layers (key),
  salt           text NOT NULL,
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'stopped')),
  slot_size      integer NOT NULL CHECK (slot_size BETWEEN 1 AND 10000),
  slot           int4range,
  ramp_percent   double precision NOT NULL DEFAULT 0 CHECK (ramp_percent BETWEEN 0 AND 100),
  targeting      jsonb NOT NULL DEFAULT '[]',
  overrides      jsonb NOT NULL DEFAULT '{}',
  alpha          double precision NOT NULL CHECK (alpha > 0 AND alpha < 1),
  min_effect     double precision NOT NULL CHECK (min_effect > 0),
  covariate_days integer NOT NULL CHECK (covariate_days BETWEEN 0 AND 90),
  stop_reason    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  started_at     timestamptz,
  stopped_at     timestamptz,
  CHECK ((status = 'draft') = (started_at IS NULL)),
  CHECK ((status = 'stopped') = (stopped_at IS NOT NULL)),
  CHECK (status = 'draft' OR slot IS NOT NULL),
  -- Two running experiments in one layer can never share a user, whatever the application does.
  CONSTRAINT experiments_slots_disjoint
    EXCLUDE USING gist (layer_key WITH =, slot WITH &&) WHERE (status = 'running')
);

CREATE TABLE variants (
  experiment_id uuid NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
  key           text NOT NULL,
  name          text NOT NULL,
  weight        double precision NOT NULL CHECK (weight > 0),
  is_control    boolean NOT NULL,
  position      integer NOT NULL,
  PRIMARY KEY (experiment_id, key)
);
CREATE UNIQUE INDEX variants_one_control ON variants (experiment_id) WHERE is_control;

CREATE TABLE experiment_metrics (
  experiment_id uuid NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
  metric_key    text NOT NULL REFERENCES metrics (key),
  role          text NOT NULL CHECK (role IN ('primary', 'guardrail', 'secondary')),
  margin        double precision NOT NULL DEFAULT 0 CHECK (margin >= 0),
  position      integer NOT NULL,
  PRIMARY KEY (experiment_id, metric_key)
);

-- Single row, bumped inside every transaction that changes what SDKs see. Doubles as the ETag.
CREATE TABLE config_version (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  version  bigint NOT NULL
);
INSERT INTO config_version (version) VALUES (1);

CREATE TABLE audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
  action        text NOT NULL,
  detail        jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_by_experiment ON audit_log (experiment_id, id);

-- Raw facts. Insert-only and idempotent: replaying a batch changes nothing.
CREATE TABLE exposures (
  experiment_id uuid NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
  unit_id       text NOT NULL,
  -- Part of the key, so a unit that saw two variants has two rows and is detected as a crossover.
  variant_key   text NOT NULL,
  first_at      timestamptz NOT NULL,
  PRIMARY KEY (experiment_id, unit_id, variant_key),
  FOREIGN KEY (experiment_id, variant_key) REFERENCES variants (experiment_id, key)
);
CREATE INDEX exposures_by_unit ON exposures (unit_id);

CREATE TABLE events (
  id          text PRIMARY KEY,
  unit_id     text NOT NULL,
  name        text NOT NULL,
  value       double precision NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_by_unit ON events (unit_id, name, occurred_at) INCLUDE (value);

-- Work queue: units whose derived rows are stale.
CREATE TABLE dirty_units (
  unit_id   text PRIMARY KEY,
  marked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dirty_units_by_age ON dirty_units (marked_at);

-- Derived state, always rebuildable from exposures + events.
CREATE TABLE unit_states (
  experiment_id uuid NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
  unit_id       text NOT NULL,
  variant_key   text NOT NULL,
  first_at      timestamptz NOT NULL,
  crossover     boolean NOT NULL,
  PRIMARY KEY (experiment_id, unit_id)
);

CREATE TABLE unit_metrics (
  experiment_id uuid NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
  unit_id       text NOT NULL,
  metric_key    text NOT NULL,
  y             double precision NOT NULL,
  x             double precision NOT NULL,
  PRIMARY KEY (experiment_id, unit_id, metric_key)
);

CREATE FUNCTION metric_value(aggregation text, cap double precision, n bigint, total double precision)
RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE aggregation
    WHEN 'conversion' THEN (n > 0)::int::double precision
    -- least() ignores NULLs, so an absent cap means "no cap".
    WHEN 'count' THEN least(n::double precision, cap)
    ELSE least(coalesce(total, 0), cap)
  END
$$;
