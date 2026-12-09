-- 0019 · Model registry (#176). Slot requested on #200; renamed before review if reallocated.
--
-- A model version is an immutable parameter document (canonical JSON + SHA-256)
-- bound to one family, one class label and the subject types it accepts.
-- Lifecycle: draft → shadow → canary → active → retired, plus rolled_back.
-- Constraints, not convention:
--   * at most one `active` version per (family, class)        → partial unique index
--   * parameters are immutable once registered                 → trigger
--   * versions are never deleted                               → trigger
--   * transitions are append-only rows                         → triggers
--   * a version's state only changes to the state its latest transition names,
--     and a transition must start from the version's current state along an
--     allowed edge                                              → triggers
-- Legacy models outside the class readiness gate (#186) may be registered
-- straight from draft to active, for attribution only; gated families must go
-- through shadow and canary.

CREATE TABLE IF NOT EXISTS model_families (
  family_id     TEXT PRIMARY KEY CHECK (family_id GLOB '[a-z]*' AND length(family_id) <= 64),
  quantity      TEXT NOT NULL CHECK (quantity IN ('risk_severity','model_confidence','coverage','market_size','wallet_creditworthiness')),
  description   TEXT NOT NULL,
  outside_gate  INTEGER NOT NULL DEFAULT 0 CHECK (outside_gate IN (0,1)),
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_versions (
  version_id     TEXT PRIMARY KEY,                       -- '<family_id>@<version>'
  family_id      TEXT NOT NULL REFERENCES model_families(family_id),
  version        TEXT NOT NULL,
  class_label    TEXT NOT NULL,                          -- provisional until #110; '_wallet' / '_protocol' for subject-level models
  subject_types  TEXT NOT NULL,                          -- JSON array
  quantity       TEXT NOT NULL,
  params_json    TEXT NOT NULL,                          -- canonical JSON
  params_hash    TEXT NOT NULL CHECK (length(params_hash) = 64),
  code_revision  TEXT,
  card_ref       TEXT,                                   -- docs/models/cards/<class>.md (#186)
  author_role    TEXT NOT NULL,                          -- roles, never personal names
  reviewer_role  TEXT,
  state          TEXT NOT NULL DEFAULT 'draft'
                 CHECK (state IN ('draft','shadow','canary','active','retired','rolled_back')),
  created_at     TEXT NOT NULL,
  UNIQUE (family_id, version),
  CHECK (version_id = family_id || '@' || version)
);

CREATE UNIQUE INDEX IF NOT EXISTS model_versions_one_active
  ON model_versions (family_id, class_label) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS model_transitions (
  transition_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id     TEXT NOT NULL REFERENCES model_versions(version_id),
  from_state     TEXT NOT NULL,
  to_state       TEXT NOT NULL,
  actor_role     TEXT NOT NULL,
  reason         TEXT NOT NULL CHECK (length(reason) > 0),
  at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_transitions_by_version ON model_transitions (version_id, transition_id);

CREATE TRIGGER IF NOT EXISTS model_versions_params_immutable
BEFORE UPDATE OF version_id, family_id, version, class_label, subject_types, quantity, params_json, params_hash, created_at ON model_versions
BEGIN SELECT RAISE(ABORT, 'model_versions: parameters are immutable; register a new version'); END;

CREATE TRIGGER IF NOT EXISTS model_versions_no_delete
BEFORE DELETE ON model_versions
BEGIN SELECT RAISE(ABORT, 'model_versions: versions are never deleted; retire instead'); END;

CREATE TRIGGER IF NOT EXISTS model_versions_insert_as_draft
BEFORE INSERT ON model_versions WHEN NEW.state <> 'draft'
BEGIN SELECT RAISE(ABORT, 'model_versions: register as draft, then transition'); END;

CREATE TRIGGER IF NOT EXISTS model_versions_state_follows_transition
BEFORE UPDATE OF state ON model_versions
WHEN NEW.state IS NOT (SELECT to_state FROM model_transitions WHERE version_id = NEW.version_id ORDER BY transition_id DESC LIMIT 1)
BEGIN SELECT RAISE(ABORT, 'model_versions: state changes only through a model_transitions row'); END;

CREATE TRIGGER IF NOT EXISTS model_transitions_valid_edge
BEFORE INSERT ON model_transitions
WHEN NEW.from_state IS NOT (SELECT state FROM model_versions WHERE version_id = NEW.version_id)
  OR (NEW.from_state || '>' || NEW.to_state) NOT IN (
       'draft>shadow','draft>retired',
       'shadow>canary','shadow>draft','shadow>retired',
       'canary>active','canary>rolled_back','canary>retired',
       'active>retired','active>rolled_back')
     AND NOT (NEW.from_state = 'draft' AND NEW.to_state = 'active'
              AND (SELECT f.outside_gate FROM model_versions v JOIN model_families f ON f.family_id = v.family_id
                   WHERE v.version_id = NEW.version_id) = 1)
BEGIN SELECT RAISE(ABORT, 'model_transitions: not an allowed transition from the current state'); END;

CREATE TRIGGER IF NOT EXISTS model_transitions_no_update
BEFORE UPDATE ON model_transitions
BEGIN SELECT RAISE(ABORT, 'model_transitions: append-only'); END;

CREATE TRIGGER IF NOT EXISTS model_transitions_no_delete
BEFORE DELETE ON model_transitions
BEGIN SELECT RAISE(ABORT, 'model_transitions: append-only'); END;
