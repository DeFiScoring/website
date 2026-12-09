-- 0020 · Risk lineage (#175): observation → feature → model evaluation → dimension value.
-- Slot requested on #200; renamed before review if reallocated. Snapshots are 0021 (#179).
--
-- Rules:
--   * append-only: every table refuses UPDATE and DELETE by trigger; a correction
--     is a new row whose `supersedes_id` names the row it corrects;
--   * every row carries subject_type, subject_id and a timestamp;
--   * decimals are TEXT (exact decimal strings), never REAL;
--   * a missing input is never stored as a value: value columns are NULL unless
--     the status says something was observed (CHECK);
--   * ids are content hashes of the natural key, so replaying an input set is
--     a no-op (INSERT OR IGNORE) and yields byte-identical rows.
-- Status vocabulary follows #119 (docs/data-status.md), plus `superseded`.

CREATE TABLE IF NOT EXISTS observations (
  observation_id  TEXT PRIMARY KEY CHECK (length(observation_id) = 64),
  subject_type    TEXT NOT NULL,
  subject_id      TEXT NOT NULL,
  metric_key      TEXT NOT NULL,
  value_text      TEXT,                                   -- exact decimal string
  unit            TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','conflicting','superseded')),
  source_id       TEXT NOT NULL,
  source_class    TEXT NOT NULL,
  observed_at     TEXT NOT NULL,
  effective_at    TEXT,
  ingested_at     TEXT NOT NULL,
  raw_pointer     TEXT,                                   -- R2 key or URL-less locator (#114)
  raw_hash        TEXT,
  job_run_id      TEXT,
  value_hash      TEXT NOT NULL CHECK (length(value_hash) = 64),
  supersedes_id   TEXT REFERENCES observations(observation_id),
  CHECK ((status IN ('observed','observed_zero','stale')) = (value_text IS NOT NULL)),
  CHECK (status <> 'observed_zero' OR CAST(value_text AS REAL) = 0)
);
CREATE INDEX IF NOT EXISTS observations_natural ON observations (subject_type, subject_id, metric_key, source_id, observed_at, ingested_at);

CREATE TABLE IF NOT EXISTS features (
  feature_id          TEXT PRIMARY KEY CHECK (length(feature_id) = 64),
  subject_type        TEXT NOT NULL,
  subject_id          TEXT NOT NULL,
  feature_key         TEXT NOT NULL,
  definition_version  TEXT NOT NULL,
  value_text          TEXT,
  unit                TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('observed','stale','partial','unavailable','insufficient','conflicting','superseded')),
  window_start        TEXT NOT NULL,
  window_end          TEXT NOT NULL,
  sampling_json       TEXT NOT NULL,                      -- {interval, expected, present, gaps:[…]}
  computed_at         TEXT NOT NULL,
  age_seconds         INTEGER NOT NULL CHECK (age_seconds >= 0),  -- age of the newest input at computation
  missingness_json    TEXT NOT NULL,                      -- [{source_id|metric_key, status}] — required inputs absent
  disagreement_json   TEXT,                               -- {values:[…], spread, tolerance, rule, resolution:'resolved'|'unresolved'}
  supersedes_id       TEXT REFERENCES features(feature_id),
  CHECK ((status IN ('observed','stale','partial')) = (value_text IS NOT NULL)),
  CHECK (window_end >= window_start)
);
CREATE INDEX IF NOT EXISTS features_by_subject ON features (subject_type, subject_id, feature_key, computed_at);

CREATE TABLE IF NOT EXISTS feature_inputs (
  feature_id      TEXT NOT NULL REFERENCES features(feature_id),
  observation_id  TEXT NOT NULL REFERENCES observations(observation_id),
  subject_type    TEXT NOT NULL,
  subject_id      TEXT NOT NULL,
  linked_at       TEXT NOT NULL,
  PRIMARY KEY (feature_id, observation_id)
);

CREATE TABLE IF NOT EXISTS model_evaluations (
  evaluation_id       TEXT PRIMARY KEY CHECK (length(evaluation_id) = 64),
  subject_type        TEXT NOT NULL,
  subject_id          TEXT NOT NULL,
  version_id          TEXT NOT NULL REFERENCES model_versions(version_id),
  params_hash         TEXT NOT NULL CHECK (length(params_hash) = 64),
  as_of               TEXT NOT NULL,
  evaluated_at        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('complete','abstained','failed')),
  resolved_weights_json TEXT NOT NULL,                    -- the weights actually applied, not a reference
  confidence_level    TEXT,
  coverage_json       TEXT NOT NULL,                      -- {value, observed, required, missing:[…]}
  abstention_reason   TEXT,
  output_json         TEXT NOT NULL,
  output_hash         TEXT NOT NULL CHECK (length(output_hash) = 64),
  CHECK ((status = 'abstained') = (abstention_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS model_evaluations_by_subject ON model_evaluations (subject_type, subject_id, as_of);

CREATE TABLE IF NOT EXISTS evaluation_inputs (
  evaluation_id  TEXT NOT NULL REFERENCES model_evaluations(evaluation_id),
  feature_id     TEXT NOT NULL REFERENCES features(feature_id),
  subject_type   TEXT NOT NULL,
  subject_id     TEXT NOT NULL,
  linked_at      TEXT NOT NULL,
  PRIMARY KEY (evaluation_id, feature_id)
);

CREATE TABLE IF NOT EXISTS dimension_values (
  dimension_value_id  TEXT PRIMARY KEY CHECK (length(dimension_value_id) = 64),
  evaluation_id       TEXT NOT NULL REFERENCES model_evaluations(evaluation_id),
  subject_type        TEXT NOT NULL,
  subject_id          TEXT NOT NULL,
  dimension_key       TEXT NOT NULL,
  state               TEXT NOT NULL CHECK (state IN ('assessed','not_applicable','insufficient','stale','conflicting')),
  severity            INTEGER,
  direction           TEXT NOT NULL CHECK (direction = 'higher_is_more_risk'),
  horizon             TEXT NOT NULL,
  top_features_json   TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  UNIQUE (evaluation_id, dimension_key),
  CHECK ((state = 'assessed') = (severity IS NOT NULL))
);

-- Append-only.
CREATE TRIGGER IF NOT EXISTS observations_no_update BEFORE UPDATE ON observations BEGIN SELECT RAISE(ABORT, 'observations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS observations_no_delete BEFORE DELETE ON observations BEGIN SELECT RAISE(ABORT, 'observations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS features_no_update BEFORE UPDATE ON features BEGIN SELECT RAISE(ABORT, 'features: append-only'); END;
CREATE TRIGGER IF NOT EXISTS features_no_delete BEFORE DELETE ON features BEGIN SELECT RAISE(ABORT, 'features: append-only'); END;
CREATE TRIGGER IF NOT EXISTS feature_inputs_no_update BEFORE UPDATE ON feature_inputs BEGIN SELECT RAISE(ABORT, 'feature_inputs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS feature_inputs_no_delete BEFORE DELETE ON feature_inputs BEGIN SELECT RAISE(ABORT, 'feature_inputs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_evaluations_no_update BEFORE UPDATE ON model_evaluations BEGIN SELECT RAISE(ABORT, 'model_evaluations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_evaluations_no_delete BEFORE DELETE ON model_evaluations BEGIN SELECT RAISE(ABORT, 'model_evaluations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS evaluation_inputs_no_update BEFORE UPDATE ON evaluation_inputs BEGIN SELECT RAISE(ABORT, 'evaluation_inputs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS evaluation_inputs_no_delete BEFORE DELETE ON evaluation_inputs BEGIN SELECT RAISE(ABORT, 'evaluation_inputs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS dimension_values_no_update BEFORE UPDATE ON dimension_values BEGIN SELECT RAISE(ABORT, 'dimension_values: append-only'); END;
CREATE TRIGGER IF NOT EXISTS dimension_values_no_delete BEFORE DELETE ON dimension_values BEGIN SELECT RAISE(ABORT, 'dimension_values: append-only'); END;

-- An evaluation may only reference a version that is registered and not a draft.
CREATE TRIGGER IF NOT EXISTS model_evaluations_registered_version
BEFORE INSERT ON model_evaluations
WHEN (SELECT state FROM model_versions WHERE version_id = NEW.version_id) IS NULL
  OR (SELECT state FROM model_versions WHERE version_id = NEW.version_id) = 'draft'
  OR (SELECT params_hash FROM model_versions WHERE version_id = NEW.version_id) <> NEW.params_hash
BEGIN SELECT RAISE(ABORT, 'model_evaluations: version must be registered, past draft, and the params hash must match'); END;
