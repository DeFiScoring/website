-- Inclusion decisions (#153), table inclusion_decisions (the issue says
-- registry_inclusion_decisions; the registry_ prefix is reserved for tables
-- carrying the #150 provenance columns, which test/registry.mjs enforces): one recorded, dated, explained decision per
-- catalogued subject, under a published policy version.
--
-- Append-only. A new decision supersedes the current one by setting
-- superseded_at/superseded_by on the old row (once); nothing else on a row can
-- change and nothing is deleted, so a decision in force at any past time can
-- be read back. Policy changes re-evaluate prospectively: they add rows and
-- never rewrite published snapshots (#165).
--
-- Decision: pending | included | unranked | excluded. 'under_review' is a
-- marker on any decision while a correction is open (#158), not a fifth
-- decision. Times are unix ms UTC, as in 0018_registry.

CREATE TABLE IF NOT EXISTS inclusion_decisions (
  decision_id          TEXT    PRIMARY KEY,
  subject_type         TEXT    NOT NULL,          -- #156 subject reference
  subject_id           TEXT    NOT NULL,
  policy_version       TEXT    NOT NULL,
  decision             TEXT    NOT NULL CHECK (decision IN ('pending', 'included', 'unranked', 'excluded')),
  reasons              TEXT    NOT NULL CHECK (json_valid(reasons) AND json_type(reasons) = 'array'),
  evidence             TEXT    NOT NULL CHECK (json_valid(evidence)),
  risk_rating_eligible INTEGER NOT NULL DEFAULT 0 CHECK (risk_rating_eligible IN (0, 1)),
  under_review         INTEGER NOT NULL DEFAULT 0 CHECK (under_review IN (0, 1)),
  class                TEXT,                      -- primary class at decision time (#151), for queue filters
  chains               TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(chains) AND json_type(chains) = 'array'),
  decided_at           INTEGER NOT NULL,
  decided_by_kind      TEXT    NOT NULL CHECK (decided_by_kind IN ('job', 'steward')),
  decided_by           TEXT    NOT NULL,          -- job run id or steward id
  review_by            INTEGER,                   -- re-evaluate no later than this
  override_reason      TEXT,
  override_expires_at  INTEGER,
  superseded_at        INTEGER,
  superseded_by        TEXT    REFERENCES inclusion_decisions(decision_id) DEFERRABLE INITIALLY DEFERRED,
  -- A decision other than 'included' always carries at least one reason code.
  CHECK (decision = 'included' OR json_array_length(reasons) >= 1),
  CHECK (decision <> 'included' OR json_array_length(reasons) = 0),
  CHECK (risk_rating_eligible = 0 OR decision = 'included'),
  -- A steward override records actor, reason and expiry (#117).
  CHECK (decided_by_kind <> 'steward' OR (override_reason IS NOT NULL AND override_expires_at IS NOT NULL
         AND override_expires_at > decided_at)),
  CHECK ((superseded_at IS NULL) = (superseded_by IS NULL))
);

-- Exactly one current decision per subject.
CREATE UNIQUE INDEX IF NOT EXISTS uq_inclusion_current
  ON inclusion_decisions (subject_type, subject_id) WHERE superseded_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_inclusion_queue
  ON inclusion_decisions (decision, superseded_at, decided_at);

CREATE INDEX IF NOT EXISTS idx_inclusion_subject
  ON inclusion_decisions (subject_type, subject_id, decided_at);

CREATE TRIGGER IF NOT EXISTS trg_inclusion_no_delete
BEFORE DELETE ON inclusion_decisions
BEGIN
  SELECT RAISE(ABORT, 'inclusion_decisions: append-only');
END;

-- Only the supersession link may be set, once; everything else is immutable.
CREATE TRIGGER IF NOT EXISTS trg_inclusion_append_only
BEFORE UPDATE ON inclusion_decisions
WHEN OLD.superseded_at IS NOT NULL
  OR NEW.decision_id IS NOT OLD.decision_id OR NEW.subject_type IS NOT OLD.subject_type
  OR NEW.subject_id IS NOT OLD.subject_id OR NEW.policy_version IS NOT OLD.policy_version
  OR NEW.decision IS NOT OLD.decision OR NEW.reasons IS NOT OLD.reasons
  OR NEW.evidence IS NOT OLD.evidence OR NEW.risk_rating_eligible IS NOT OLD.risk_rating_eligible
  OR NEW.under_review IS NOT OLD.under_review OR NEW.class IS NOT OLD.class
  OR NEW.chains IS NOT OLD.chains OR NEW.decided_at IS NOT OLD.decided_at
  OR NEW.decided_by_kind IS NOT OLD.decided_by_kind OR NEW.decided_by IS NOT OLD.decided_by
  OR NEW.review_by IS NOT OLD.review_by OR NEW.override_reason IS NOT OLD.override_reason
  OR NEW.override_expires_at IS NOT OLD.override_expires_at
  OR NEW.superseded_at < OLD.decided_at
BEGIN
  SELECT RAISE(ABORT, 'inclusion_decisions: append-only; supersede instead');
END;
