-- 0085: investment policies and limit exceptions for a Pro client book (#827).
-- Slot claimed by DFS-20261224-S07Q on #200 (issuecomment-8069422218).
--
-- Needs 0070 (books and roles). Nothing writes here yet: no route calls
-- worker/lib/pro/policies.js, and every book sits behind client_books in
-- PRO_REPORT_FLAGS, which is off. Contract: docs/data-contracts/risk-mandate.md.
--
-- Additive only. The holdings a limit was tested on are never stored, only
-- their digest. Member ids are opaque.
-- worker/lib/account-delete.js and account-export.js list the tables.
-- Rollback: leave the flag off. Nothing else reads these tables.

CREATE TABLE IF NOT EXISTS pro_policy_revisions (
  book_id          TEXT NOT NULL REFERENCES pro_books(book_id),
  policy_id        TEXT NOT NULL,
  version          INTEGER NOT NULL CHECK (version >= 1),
  based_on         INTEGER NOT NULL CHECK (based_on >= 0 AND based_on < version),  -- the version in force when proposed; 0: none
  policy_json      TEXT NOT NULL,
  policy_digest    TEXT NOT NULL,
  proposed_by      TEXT NOT NULL,
  proposed_at      TEXT NOT NULL,
  accepted_by      TEXT,
  accepted_at      TEXT,
  positions_digest TEXT,                  -- the frozen portfolio of the dry run
  dry_run_digest   TEXT,                  -- the comparison the reviewer accepted
  PRIMARY KEY (book_id, policy_id, version),
  CHECK (accepted_by IS NULL OR accepted_by <> proposed_by),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL) AND (accepted_at IS NULL) = (positions_digest IS NULL) AND (accepted_at IS NULL) = (dry_run_digest IS NULL))
);
-- One accepted successor for each version: of two acceptances racing from the
-- same version in force, one fails.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pro_policy_successor ON pro_policy_revisions(book_id, policy_id, based_on) WHERE accepted_at IS NOT NULL;

-- A revision is never edited. A change is a new revision, and acceptance is recorded once.
CREATE TRIGGER IF NOT EXISTS pro_policy_revisions_fixed BEFORE UPDATE ON pro_policy_revisions
WHEN OLD.accepted_at IS NOT NULL OR NEW.accepted_at IS NULL
  OR NEW.book_id IS NOT OLD.book_id OR NEW.policy_id IS NOT OLD.policy_id OR NEW.version IS NOT OLD.version OR NEW.based_on IS NOT OLD.based_on
  OR NEW.policy_json IS NOT OLD.policy_json OR NEW.policy_digest IS NOT OLD.policy_digest
  OR NEW.proposed_by IS NOT OLD.proposed_by OR NEW.proposed_at IS NOT OLD.proposed_at
BEGIN SELECT RAISE(ABORT, 'policy_revision_is_fixed'); END;
CREATE TRIGGER IF NOT EXISTS pro_policy_revisions_no_delete BEFORE DELETE ON pro_policy_revisions
WHEN EXISTS (SELECT 1 FROM pro_books b WHERE b.book_id = OLD.book_id AND b.erasing = 0)
BEGIN SELECT RAISE(ABORT, 'policy_revision_is_fixed'); END;
CREATE TRIGGER IF NOT EXISTS pro_policy_revisions_no_replace BEFORE INSERT ON pro_policy_revisions
WHEN EXISTS (SELECT 1 FROM pro_policy_revisions r WHERE r.book_id = NEW.book_id AND r.policy_id = NEW.policy_id
  AND (r.version = NEW.version OR (r.based_on = NEW.based_on AND r.accepted_at IS NOT NULL AND NEW.accepted_at IS NOT NULL)))
BEGIN SELECT RAISE(ABORT, 'policy_revision_is_fixed'); END;

CREATE TABLE IF NOT EXISTS pro_policy_exceptions (
  exception_id     TEXT PRIMARY KEY,
  book_id          TEXT NOT NULL,
  policy_id        TEXT NOT NULL,
  policy_version   INTEGER NOT NULL,
  group_key        TEXT NOT NULL,         -- the issuer, custodian, oracle, bridge, market or asset in breach
  state            TEXT NOT NULL CHECK (state IN ('proposed','approved','rejected','withdrawn')),
  row_version      INTEGER NOT NULL DEFAULT 1,
  requested_by     TEXT NOT NULL,
  assigned_to      TEXT NOT NULL,         -- who must resolve the breach
  expires_at       TEXT NOT NULL,
  positions_digest TEXT NOT NULL,         -- the frozen portfolio that showed the breach
  evidence_json    TEXT NOT NULL,         -- JSON array of evidence ids
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  FOREIGN KEY (book_id, policy_id, policy_version) REFERENCES pro_policy_revisions(book_id, policy_id, version)
);
CREATE INDEX IF NOT EXISTS idx_pro_policy_exceptions_policy ON pro_policy_exceptions(book_id, policy_id, policy_version);
CREATE TRIGGER IF NOT EXISTS pro_policy_exceptions_fixed BEFORE UPDATE ON pro_policy_exceptions
WHEN NEW.exception_id IS NOT OLD.exception_id OR NEW.book_id IS NOT OLD.book_id OR NEW.policy_id IS NOT OLD.policy_id
  OR NEW.policy_version IS NOT OLD.policy_version OR NEW.group_key IS NOT OLD.group_key OR NEW.requested_by IS NOT OLD.requested_by
  OR NEW.assigned_to IS NOT OLD.assigned_to OR NEW.expires_at IS NOT OLD.expires_at OR NEW.positions_digest IS NOT OLD.positions_digest
  OR NEW.evidence_json IS NOT OLD.evidence_json OR NEW.created_at IS NOT OLD.created_at
  OR NEW.row_version IS NOT OLD.row_version + 1
  OR NOT ((OLD.state = 'proposed' AND NEW.state IN ('approved','rejected','withdrawn')) OR (OLD.state = 'approved' AND NEW.state = 'withdrawn'))
BEGIN SELECT RAISE(ABORT, 'policy_exception_is_fixed'); END;
CREATE TRIGGER IF NOT EXISTS pro_policy_exceptions_no_delete BEFORE DELETE ON pro_policy_exceptions
WHEN EXISTS (SELECT 1 FROM pro_books b WHERE b.book_id = OLD.book_id AND b.erasing = 0)
BEGIN SELECT RAISE(ABORT, 'policy_exception_is_fixed'); END;
CREATE TRIGGER IF NOT EXISTS pro_policy_exceptions_no_replace BEFORE INSERT ON pro_policy_exceptions
WHEN NEW.state <> 'proposed' OR NEW.row_version <> 1 OR EXISTS (SELECT 1 FROM pro_policy_exceptions e WHERE e.exception_id = NEW.exception_id)
BEGIN SELECT RAISE(ABORT, 'policy_exception_is_fixed'); END;

-- Append-only review trace, one row for each state the exception has been in.
CREATE TABLE IF NOT EXISTS pro_policy_exception_events (
  exception_id   TEXT NOT NULL REFERENCES pro_policy_exceptions(exception_id),
  row_version    INTEGER NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('proposed','approved','rejected','withdrawn')),
  actor_user_id  TEXT NOT NULL,
  role           TEXT NOT NULL,           -- the actor's role in the book at that time
  reason         TEXT NOT NULL,
  at             TEXT NOT NULL,
  PRIMARY KEY (exception_id, row_version)
);
CREATE TRIGGER IF NOT EXISTS pro_policy_exception_events_no_update BEFORE UPDATE ON pro_policy_exception_events
BEGIN SELECT RAISE(ABORT, 'pro_policy_exception_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pro_policy_exception_events_no_delete BEFORE DELETE ON pro_policy_exception_events
WHEN EXISTS (SELECT 1 FROM pro_policy_exceptions e JOIN pro_books b ON b.book_id = e.book_id WHERE e.exception_id = OLD.exception_id AND b.erasing = 0)
BEGIN SELECT RAISE(ABORT, 'pro_policy_exception_events is append-only'); END;
-- An approval needs a reviewer who is not the person who asked.
CREATE TRIGGER IF NOT EXISTS pro_policy_exception_events_guard BEFORE INSERT ON pro_policy_exception_events
WHEN EXISTS (SELECT 1 FROM pro_policy_exception_events e WHERE e.exception_id = NEW.exception_id AND e.row_version = NEW.row_version)
  OR NOT EXISTS (SELECT 1 FROM pro_policy_exceptions x WHERE x.exception_id = NEW.exception_id AND x.row_version = NEW.row_version AND x.state = NEW.action)
  OR (NEW.action = 'approved' AND (NEW.role <> 'reviewer' OR EXISTS (SELECT 1 FROM pro_policy_exceptions x WHERE x.exception_id = NEW.exception_id AND x.requested_by = NEW.actor_user_id)))
BEGIN SELECT RAISE(ABORT, 'pro_policy_exception_events refuses this entry'); END;
