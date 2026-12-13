-- 0025 · Model change control (#185). Slot requested on #200.
--
-- A *change* is a new version for a (family, class) that has already had an
-- active version. The first version of a class goes through the readiness
-- gate (#186) instead. For a change, transitions are allowed only after:
--   draft  → shadow : an approved review by a role other than the author
--   shadow → canary : a completed shadow run and a canary plan written first
--   canary → active : no guardrail halt and a promotion row (with changelog)
-- Rollback restores the previous active version in one recorded step; the
-- only new edge, retired → active, is allowed solely for the version a
-- rollback row names, after the withdrawn version is rolled back.
-- Every table here is append-only.

CREATE TABLE IF NOT EXISTS model_change_reviews (
  review_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id       TEXT NOT NULL REFERENCES model_versions(version_id),
  previous_version_id TEXT NOT NULL REFERENCES model_versions(version_id),
  param_diff_json  TEXT NOT NULL,                     -- [{ path, from, to }]
  card_ref         TEXT NOT NULL CHECK (length(card_ref) > 0),
  fixtures_hash    TEXT NOT NULL CHECK (length(fixtures_hash) = 64),
  decision         TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  reviewer_role    TEXT NOT NULL,
  reason           TEXT NOT NULL CHECK (length(reason) > 0),
  at               TEXT NOT NULL,
  CHECK (version_id <> previous_version_id)
);
CREATE INDEX IF NOT EXISTS model_change_reviews_by_version ON model_change_reviews (version_id, review_id);

CREATE TRIGGER IF NOT EXISTS model_change_reviews_no_self_approval
BEFORE INSERT ON model_change_reviews
WHEN NEW.reviewer_role = (SELECT author_role FROM model_versions WHERE version_id = NEW.version_id)
BEGIN SELECT RAISE(ABORT, 'model_change_reviews: the reviewer role must differ from the author role'); END;

CREATE TABLE IF NOT EXISTS model_shadow_runs (
  run_id           INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id       TEXT NOT NULL REFERENCES model_versions(version_id),
  active_version_id TEXT NOT NULL REFERENCES model_versions(version_id),
  cycles_json      TEXT NOT NULL,                     -- the as_of times evaluated
  cycles           INTEGER NOT NULL CHECK (cycles >= 1),
  replay_ref       TEXT NOT NULL,                     -- archived replay set (#118/#245) or 'pending'
  impact_json      TEXT NOT NULL,
  impact_hash      TEXT NOT NULL CHECK (length(impact_hash) = 64),
  completed_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_shadow_runs_by_version ON model_shadow_runs (version_id, run_id);

CREATE TABLE IF NOT EXISTS model_canary_plans (
  plan_id          INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id       TEXT NOT NULL REFERENCES model_versions(version_id),
  selection_rule   TEXT NOT NULL,                     -- e.g. 'sha256(version_id|subject) < fraction'
  subjects_json    TEXT NOT NULL,                     -- the resulting subset, recorded
  entry_criteria_json TEXT NOT NULL,
  exit_criteria_json  TEXT NOT NULL,
  guardrails_json  TEXT NOT NULL,                     -- declared limits, before the canary starts
  actor_role       TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_canary_plans_by_version ON model_canary_plans (version_id, plan_id);

CREATE TABLE IF NOT EXISTS model_guardrail_events (
  event_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id       TEXT NOT NULL REFERENCES model_versions(version_id),
  stage            TEXT NOT NULL CHECK (stage IN ('canary','promotion')),
  metric           TEXT NOT NULL,
  observed         REAL NOT NULL,
  limit_value      REAL NOT NULL,
  snapshot_id      TEXT,
  at               TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_promotions (
  promotion_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id       TEXT NOT NULL UNIQUE REFERENCES model_versions(version_id),
  previous_version_id TEXT REFERENCES model_versions(version_id),
  changelog_json   TEXT NOT NULL,                     -- { what, why, expected_effect }
  actor_role       TEXT NOT NULL,
  at               TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_rollbacks (
  rollback_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  withdrawn_version_id TEXT NOT NULL REFERENCES model_versions(version_id),
  restored_version_id  TEXT NOT NULL REFERENCES model_versions(version_id),
  actor_role       TEXT NOT NULL,
  reason           TEXT NOT NULL CHECK (length(reason) > 0),
  at               TEXT NOT NULL,
  CHECK (withdrawn_version_id <> restored_version_id)
);

CREATE TRIGGER IF NOT EXISTS model_change_reviews_no_update BEFORE UPDATE ON model_change_reviews BEGIN SELECT RAISE(ABORT, 'model_change_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_change_reviews_no_delete BEFORE DELETE ON model_change_reviews BEGIN SELECT RAISE(ABORT, 'model_change_reviews: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_shadow_runs_no_update BEFORE UPDATE ON model_shadow_runs BEGIN SELECT RAISE(ABORT, 'model_shadow_runs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_shadow_runs_no_delete BEFORE DELETE ON model_shadow_runs BEGIN SELECT RAISE(ABORT, 'model_shadow_runs: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_canary_plans_no_update BEFORE UPDATE ON model_canary_plans BEGIN SELECT RAISE(ABORT, 'model_canary_plans: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_canary_plans_no_delete BEFORE DELETE ON model_canary_plans BEGIN SELECT RAISE(ABORT, 'model_canary_plans: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_guardrail_events_no_update BEFORE UPDATE ON model_guardrail_events BEGIN SELECT RAISE(ABORT, 'model_guardrail_events: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_guardrail_events_no_delete BEFORE DELETE ON model_guardrail_events BEGIN SELECT RAISE(ABORT, 'model_guardrail_events: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_promotions_no_update BEFORE UPDATE ON model_promotions BEGIN SELECT RAISE(ABORT, 'model_promotions: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_promotions_no_delete BEFORE DELETE ON model_promotions BEGIN SELECT RAISE(ABORT, 'model_promotions: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_rollbacks_no_update BEFORE UPDATE ON model_rollbacks BEGIN SELECT RAISE(ABORT, 'model_rollbacks: append-only'); END;
CREATE TRIGGER IF NOT EXISTS model_rollbacks_no_delete BEFORE DELETE ON model_rollbacks BEGIN SELECT RAISE(ABORT, 'model_rollbacks: append-only'); END;

-- ── Transition rules ───────────────────────────────────────────────────────
-- Recreate the edge check from 0019 with one added edge: retired → active,
-- only for the version the latest rollback row restores, once the withdrawn
-- version is rolled back.
DROP TRIGGER IF EXISTS model_transitions_valid_edge;
CREATE TRIGGER model_transitions_valid_edge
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
     AND NOT (NEW.from_state = 'retired' AND NEW.to_state = 'active'
              AND (SELECT r.restored_version_id FROM model_rollbacks r ORDER BY r.rollback_id DESC LIMIT 1) = NEW.version_id
              AND (SELECT v.state FROM model_versions v WHERE v.version_id =
                     (SELECT r.withdrawn_version_id FROM model_rollbacks r ORDER BY r.rollback_id DESC LIMIT 1)) = 'rolled_back')
BEGIN SELECT RAISE(ABORT, 'model_transitions: not an allowed transition from the current state'); END;

-- A change = a gated version whose (family, class) already had another version reach active.
CREATE TRIGGER IF NOT EXISTS model_transitions_change_control
BEFORE INSERT ON model_transitions
WHEN (SELECT f.outside_gate FROM model_versions v JOIN model_families f ON f.family_id = v.family_id WHERE v.version_id = NEW.version_id) = 0
 AND EXISTS (SELECT 1 FROM model_transitions t JOIN model_versions o ON o.version_id = t.version_id
             JOIN model_versions me ON me.version_id = NEW.version_id
             WHERE t.to_state = 'active' AND o.family_id = me.family_id AND o.class_label = me.class_label AND o.version_id <> me.version_id)
 AND (
   (NEW.from_state = 'draft' AND NEW.to_state = 'shadow'
     AND (SELECT decision FROM model_change_reviews WHERE version_id = NEW.version_id ORDER BY review_id DESC LIMIT 1) IS NOT 'approved')
   OR (NEW.from_state = 'shadow' AND NEW.to_state = 'canary'
     AND (NOT EXISTS (SELECT 1 FROM model_shadow_runs WHERE version_id = NEW.version_id)
          OR NOT EXISTS (SELECT 1 FROM model_canary_plans WHERE version_id = NEW.version_id)))
   OR (NEW.from_state = 'canary' AND NEW.to_state = 'active'
     AND (EXISTS (SELECT 1 FROM model_guardrail_events WHERE version_id = NEW.version_id)
          OR NOT EXISTS (SELECT 1 FROM model_promotions WHERE version_id = NEW.version_id)))
 )
BEGIN SELECT RAISE(ABORT, 'model_transitions: change control — review, shadow run, canary plan, promotion record and no guardrail halt are required in order'); END;
