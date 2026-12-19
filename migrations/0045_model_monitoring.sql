-- 0045 model monitoring (#526). Slot allocated by S03 on #200; moved from test/fixtures/model-monitoring/proposed-model-monitoring.sql.
-- Exercised by test/model-monitoring.mjs against the node:sqlite D1 shim,
-- after the migrations on main. Additive: no column is added to
-- model_versions (0019) and nothing in it changes.
--
-- model_version_reviews: tier, review-by and retirement conditions per
--   version; append-only (a new review is a new row). The interval is either
--   measured with its source or NULL = "to be set after baseline measurement".
-- model_monitoring_indicators: one row per (snapshot, version, indicator,
--   window); append-only. No row here ever changes a rating.
-- model_governance_cutover: the recorded time after which a version needs a
--   review row before it can become active (legacy versions are exempt).
CREATE TABLE IF NOT EXISTS model_version_reviews (
  review_row_id              INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id                 TEXT NOT NULL REFERENCES model_versions(version_id),
  tier                       TEXT NOT NULL CHECK (tier IN ('tier_1','tier_2','tier_3')),
  rubric_json                TEXT NOT NULL,
  review_by                  TEXT NOT NULL,
  retirement_conditions_json TEXT NOT NULL CHECK (json_valid(retirement_conditions_json) AND json_array_length(retirement_conditions_json) >= 1),
  interval_value             TEXT,
  interval_source            TEXT,
  reference_window_json      TEXT,
  actor_role                 TEXT NOT NULL CHECK (actor_role GLOB '[a-z]*' AND actor_role NOT GLOB '*[^a-z0-9_]*'),
  recorded_at                TEXT NOT NULL,
  CHECK ((interval_value IS NULL) = (interval_source IS NULL))
);
CREATE INDEX IF NOT EXISTS model_version_reviews_by_version ON model_version_reviews (version_id, review_row_id);

CREATE TABLE IF NOT EXISTS model_monitoring_indicators (
  snapshot_id   TEXT NOT NULL REFERENCES risk_snapshots(snapshot_id),
  version_id    TEXT NOT NULL REFERENCES model_versions(version_id),
  indicator     TEXT NOT NULL,
  window        TEXT NOT NULL,
  value_text    TEXT,
  numerator     INTEGER,
  denominator   INTEGER,
  limit_text    TEXT,
  limit_source  TEXT,
  status        TEXT NOT NULL CHECK (status IN ('within_limits','breached','limit_not_set','insufficient_history')),
  detail_json   TEXT NOT NULL,
  computed_at   TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, version_id, indicator, window),
  CHECK ((value_text IS NULL) = (status = 'insufficient_history')),
  CHECK (status <> 'limit_not_set' OR limit_text IS NULL),
  CHECK ((limit_text IS NULL) = (limit_source IS NULL))
);

CREATE TABLE IF NOT EXISTS model_governance_cutover (
  cutover_id   INTEGER PRIMARY KEY CHECK (cutover_id = 1),
  cutover_at   TEXT NOT NULL,
  actor_role   TEXT NOT NULL,
  reason       TEXT NOT NULL,
  recorded_at  TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS model_version_reviews_no_update BEFORE UPDATE ON model_version_reviews BEGIN SELECT RAISE(ABORT, 'model_version_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_version_reviews_no_delete BEFORE DELETE ON model_version_reviews BEGIN SELECT RAISE(ABORT, 'model_version_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_monitoring_indicators_no_update BEFORE UPDATE ON model_monitoring_indicators BEGIN SELECT RAISE(ABORT, 'model_monitoring_indicators: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_monitoring_indicators_no_delete BEFORE DELETE ON model_monitoring_indicators BEGIN SELECT RAISE(ABORT, 'model_monitoring_indicators: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_governance_cutover_no_update BEFORE UPDATE ON model_governance_cutover BEGIN SELECT RAISE(ABORT, 'model_governance_cutover: recorded once'); END;
CREATE TRIGGER IF NOT EXISTS model_governance_cutover_no_delete BEFORE DELETE ON model_governance_cutover BEGIN SELECT RAISE(ABORT, 'model_governance_cutover: recorded once'); END;
