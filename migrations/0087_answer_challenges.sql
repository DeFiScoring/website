-- 0087: challenged research-assistant answers and their human review (#806).
-- Slot claimed by DFS-20261225-S08B on #200 (issuecomment-8076010255).
--
-- A member who doubts an answer sends it for review. The server rebuilds the
-- answer from the stored runs and keeps that text here, so nobody can submit
-- figures of their own. A reviewer is a person with a staff role and never the
-- member who asked. Contract: docs/data-contracts/answer-review.md.
--
-- Additive only. Rows are written only when ANSWER_REVIEW_ENABLED is "true";
-- it is unset. account-delete.js and account-export.js list both tables.
-- Rollback: leave the variable unset.

CREATE TABLE IF NOT EXISTS answer_challenges (
  id                  TEXT PRIMARY KEY CHECK (id GLOB 'ach_*' AND length(id) = 30),
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id        TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  scenario_run_id     TEXT NOT NULL,          -- the evidence revision: the stored calculation
  lookthrough_run_id  TEXT NOT NULL,          -- and the stored holdings it was made from
  wording_version     TEXT NOT NULL,
  model_revision      TEXT,                   -- NULL: fixed wording, no model wrote the answer
  statement_id        TEXT,                   -- NULL: the member was not sure which
  consent_version     TEXT NOT NULL,          -- which wording the member agreed to
  content_json        TEXT CHECK (content_json IS NULL OR json_valid(content_json)),  -- NULL once taken back, expired, or 180 days after the decision
  content_hash        TEXT NOT NULL CHECK (content_hash GLOB 'sha256:*'),
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_answer_challenges_user ON answer_challenges (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_answer_challenges_portfolio ON answer_challenges (portfolio_id);
-- One live challenge per statement of a run. Taking it back frees the place.
CREATE UNIQUE INDEX IF NOT EXISTS idx_answer_challenges_one ON answer_challenges (user_id, scenario_run_id, COALESCE(statement_id, ''))
  WHERE content_json IS NOT NULL;

-- The state is the newest event. seq is the version a change must name.
CREATE TABLE IF NOT EXISTS answer_challenge_events (
  challenge_id   TEXT NOT NULL REFERENCES answer_challenges(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  state          TEXT NOT NULL CHECK (state IN ('received','in_review','decided','withdrawn','expired')),
  actor_kind     TEXT NOT NULL CHECK (actor_kind IN ('asker','reviewer','system')),
  actor_id       TEXT NOT NULL,
  outcome        TEXT CHECK (outcome IN ('stands','reworded','not_supported','insufficient_evidence')),
  statement_id   TEXT,                        -- the statement the decision is about
  explanation    TEXT CHECK (explanation IS NULL OR length(explanation) <= 1000),
  corrected_text TEXT CHECK (corrected_text IS NULL OR length(corrected_text) <= 500),
  at             INTEGER NOT NULL,
  PRIMARY KEY (challenge_id, seq),
  CHECK ((state = 'decided') = (outcome IS NOT NULL)),
  CHECK ((state = 'decided') = (explanation IS NOT NULL)),
  CHECK (COALESCE(outcome = 'reworded', 0) = (corrected_text IS NOT NULL)),
  CHECK (corrected_text IS NULL OR statement_id IS NOT NULL),
  CHECK (state NOT IN ('in_review','decided') OR actor_kind = 'reviewer'),
  CHECK (state <> 'withdrawn' OR actor_kind = 'asker'),
  CHECK ((state = 'expired') = (actor_kind = 'system'))   -- nobody decided in time: only the daily job records it
);

-- For the daily job that erases old copies (retention-prune.js).
CREATE INDEX IF NOT EXISTS idx_answer_challenges_kept ON answer_challenges (created_at) WHERE content_json IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_answer_challenge_events_decided ON answer_challenge_events (at) WHERE state = 'decided';

-- The only change a challenge allows is that its content is erased.
CREATE TRIGGER IF NOT EXISTS answer_challenges_fixed BEFORE UPDATE ON answer_challenges
WHEN OLD.content_json IS NULL OR NEW.content_json IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.portfolio_id IS NOT OLD.portfolio_id OR NEW.scenario_run_id IS NOT OLD.scenario_run_id OR NEW.lookthrough_run_id IS NOT OLD.lookthrough_run_id
  OR NEW.wording_version IS NOT OLD.wording_version OR NEW.model_revision IS NOT OLD.model_revision OR NEW.statement_id IS NOT OLD.statement_id
  OR NEW.consent_version IS NOT OLD.consent_version OR NEW.content_hash IS NOT OLD.content_hash OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'answer_challenges: only the content can be removed'); END;
CREATE TRIGGER IF NOT EXISTS answer_challenges_no_replace BEFORE INSERT ON answer_challenges
WHEN EXISTS (SELECT 1 FROM answer_challenges WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'answer_challenges: the id is taken'); END;

CREATE TRIGGER IF NOT EXISTS answer_challenge_events_no_update BEFORE UPDATE ON answer_challenge_events
BEGIN SELECT RAISE(ABORT, 'answer_challenge_events is append-only'); END;
-- History goes only with its challenge (account or portfolio deletion).
CREATE TRIGGER IF NOT EXISTS answer_challenge_events_no_delete BEFORE DELETE ON answer_challenge_events
WHEN EXISTS (SELECT 1 FROM answer_challenges WHERE id = OLD.challenge_id)
BEGIN SELECT RAISE(ABORT, 'answer_challenge_events is append-only'); END;
-- One more than the newest, never after an end state, and never the member as their own reviewer.
CREATE TRIGGER IF NOT EXISTS answer_challenge_events_order BEFORE INSERT ON answer_challenge_events
WHEN NEW.seq IS NOT (SELECT COALESCE(MAX(seq), 0) + 1 FROM answer_challenge_events WHERE challenge_id = NEW.challenge_id)
  OR EXISTS (SELECT 1 FROM answer_challenge_events WHERE challenge_id = NEW.challenge_id AND state IN ('decided','withdrawn','expired'))
BEGIN SELECT RAISE(ABORT, 'answer_review_conflict'); END;
CREATE TRIGGER IF NOT EXISTS answer_challenge_events_independent BEFORE INSERT ON answer_challenge_events
WHEN NEW.actor_kind = 'reviewer' AND NEW.actor_id = (SELECT user_id FROM answer_challenges WHERE id = NEW.challenge_id)
BEGIN SELECT RAISE(ABORT, 'answer_review_own_challenge'); END;
