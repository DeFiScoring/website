-- 0020 · Risk lineage (#175): observation → feature → model evaluation → dimension value.
-- Slot requested on #200; renamed before review if reallocated. Snapshots are 0021 (#179).
--
-- Rules:
--   * append-only: every table refuses DELETE and UPDATE by trigger; a correction
--     is a new row whose `supersedes_id` names the row it corrects (the one
--     exception: observations' #197 state marks, see below);
--   * every row carries subject_type, subject_id and a timestamp;
--   * decimals are TEXT (exact decimal strings), never REAL;
--   * a missing input is never stored as a value: value columns are NULL unless
--     the status says something was observed (CHECK);
--   * ids are content hashes of the natural key, so replaying an input set is
--     a no-op and yields byte-identical rows.
-- Status vocabulary follows #119 (docs/data-status.md) and the #194 envelope;
-- superseded is an observation state, not a status.

-- observations is also the D1 store behind the #197 ingestion contract
-- (worker/lib/ingest-contract.js applyBatch, via worker/lib/observation-store-d1.js):
-- one row per (obs_key, revision); a restatement is revision n+1 and the
-- previous revision is marked superseded; a reorg marks rows orphaned. The
-- only UPDATEs allowed are those state marks and the within-run provenance
-- choice (locator/raw_ref); every fact column is immutable (trigger below).
-- The projected columns (subject_id … raw_hash) are copies of the stored
-- envelope (envelope_json), kept for the lineage joins.
CREATE TABLE IF NOT EXISTS observations (
  observation_id  TEXT PRIMARY KEY CHECK (length(observation_id) = 64),   -- sha256(obs_key, revision)
  obs_key         TEXT NOT NULL,
  series_key      TEXT NOT NULL,
  revision        INTEGER NOT NULL CHECK (revision >= 1),
  content_hash    TEXT NOT NULL,
  supersedes_hash TEXT,
  state           TEXT NOT NULL CHECK (state IN ('current','superseded','orphaned')),
  state_reason    TEXT,
  late            INTEGER NOT NULL CHECK (late IN (0,1)),
  revision_reason TEXT,
  envelope_json   TEXT NOT NULL,
  subject_type    TEXT,                                   -- set by lineage; NULL for envelopes that carry none
  subject_id      TEXT NOT NULL,
  metric_key      TEXT NOT NULL,                          -- the envelope's dataset
  evidence_type   TEXT NOT NULL,
  sub_kind        TEXT,
  value_text      TEXT,                                   -- exact decimal string
  unit            TEXT,
  status          TEXT NOT NULL CHECK (status IN ('observed','observed_zero','stale','partial','unavailable','insufficient','unpriced','demo','conflicting')),
  source_id       TEXT NOT NULL,
  source_class    TEXT,
  observed_at     TEXT NOT NULL,
  effective_at    TEXT,
  ingested_at     TEXT NOT NULL,
  raw_pointer     TEXT,                                   -- the envelope's locator (#114)
  raw_hash        TEXT,                                   -- the envelope's raw_ref (#196)
  job_run_id      TEXT NOT NULL,
  supersedes_id   TEXT REFERENCES observations(observation_id),
  UNIQUE (obs_key, revision),
  CHECK ((supersedes_id IS NULL) = (revision = 1)),
  CHECK (status NOT IN ('observed','observed_zero','stale') OR value_text IS NOT NULL),
  CHECK (status NOT IN ('unavailable','insufficient','unpriced','conflicting') OR value_text IS NULL),
  CHECK (status <> 'observed_zero' OR CAST(value_text AS REAL) = 0)
);
CREATE INDEX IF NOT EXISTS observations_natural ON observations (subject_type, subject_id, metric_key, source_id, observed_at, ingested_at);
CREATE INDEX IF NOT EXISTS observations_series ON observations (series_key, state);

-- #197 dead letters and attempt ledger. Both append-only.
CREATE TABLE IF NOT EXISTS observation_dead_letters (
  dead_letter_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          TEXT NOT NULL,
  attempt_id      TEXT NOT NULL,
  ingested_at     TEXT NOT NULL,
  reason          TEXT NOT NULL,
  raw_ref         TEXT,
  detail          TEXT,
  record_json     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS observation_dead_letters_by_attempt ON observation_dead_letters (attempt_id);
CREATE TABLE IF NOT EXISTS observation_attempts (
  attempt_id      TEXT PRIMARY KEY,
  batch_digest    TEXT,
  result_json     TEXT NOT NULL
);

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
-- Facts are immutable; only the #197 state marks and the within-run provenance
-- choice may change, and a state never goes back to current or out of orphaned.
CREATE TRIGGER IF NOT EXISTS observations_no_update BEFORE UPDATE ON observations
  WHEN NEW.observation_id IS NOT OLD.observation_id OR NEW.obs_key IS NOT OLD.obs_key OR NEW.series_key IS NOT OLD.series_key OR NEW.revision IS NOT OLD.revision OR NEW.content_hash IS NOT OLD.content_hash OR NEW.supersedes_hash IS NOT OLD.supersedes_hash OR NEW.late IS NOT OLD.late OR NEW.revision_reason IS NOT OLD.revision_reason OR NEW.subject_type IS NOT OLD.subject_type OR NEW.subject_id IS NOT OLD.subject_id OR NEW.metric_key IS NOT OLD.metric_key OR NEW.evidence_type IS NOT OLD.evidence_type OR NEW.sub_kind IS NOT OLD.sub_kind OR NEW.value_text IS NOT OLD.value_text OR NEW.unit IS NOT OLD.unit OR NEW.status IS NOT OLD.status OR NEW.source_id IS NOT OLD.source_id OR NEW.source_class IS NOT OLD.source_class OR NEW.observed_at IS NOT OLD.observed_at OR NEW.effective_at IS NOT OLD.effective_at OR NEW.ingested_at IS NOT OLD.ingested_at OR NEW.job_run_id IS NOT OLD.job_run_id OR NEW.supersedes_id IS NOT OLD.supersedes_id
  BEGIN SELECT RAISE(ABORT, 'observations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS observations_state_forward BEFORE UPDATE OF state ON observations
  WHEN NEW.state IS NOT OLD.state AND (NEW.state = 'current' OR OLD.state = 'orphaned')
  BEGIN SELECT RAISE(ABORT, 'observations: state only moves forward'); END;
CREATE TRIGGER IF NOT EXISTS observation_dead_letters_no_update BEFORE UPDATE ON observation_dead_letters BEGIN SELECT RAISE(ABORT, 'observation_dead_letters: append-only'); END;
CREATE TRIGGER IF NOT EXISTS observation_dead_letters_no_delete BEFORE DELETE ON observation_dead_letters BEGIN SELECT RAISE(ABORT, 'observation_dead_letters: append-only'); END;
CREATE TRIGGER IF NOT EXISTS observation_attempts_no_update BEFORE UPDATE ON observation_attempts BEGIN SELECT RAISE(ABORT, 'observation_attempts: append-only'); END;
CREATE TRIGGER IF NOT EXISTS observation_attempts_no_delete BEFORE DELETE ON observation_attempts BEGIN SELECT RAISE(ABORT, 'observation_attempts: append-only'); END;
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
