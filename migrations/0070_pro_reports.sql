-- 0070: client books, reviews, issued copies, recipient access and schedules
-- for Pro reports (#779, #780, #781, #782).
-- Slot claimed by DFS-20261223-S07N on #200 (issuecomment-8012650511).
--
-- A personal Pro report (#774 to #778) needs none of these tables: it stays on
-- the member's device. Rows are written only when client_books,
-- report_issuance, report_sharing or consent_center is on in PRO_REPORT_FLAGS.
-- All four are off by default. Contract: docs/data-contracts/reports-v2.md.
--
-- Additive only. No table holds an address, an email or a client's name; ids
-- and recipient handles are opaque and client_alias is a label the owner chose.
-- worker/lib/account-delete.js and account-export.js list the tables.
-- Rollback: leave the four flags off. Nothing else reads these tables.

CREATE TABLE IF NOT EXISTS pro_books (
  book_id        TEXT PRIMARY KEY,          -- opaque, never an address or a client name
  org_id         TEXT NOT NULL,
  owner_user_id  TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('personal','client')),
  client_alias   TEXT,                      -- tenant-local label, never returned across orgs
  purpose        TEXT NOT NULL CHECK (purpose IN ('personal_review','client_review','research')),
  -- Set only while the owner's account is being erased; see the triggers below.
  erasing        INTEGER NOT NULL DEFAULT 0 CHECK (erasing IN (0, 1)),
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_books_org ON pro_books(org_id);
CREATE INDEX IF NOT EXISTS idx_pro_books_owner ON pro_books(owner_user_id);

CREATE TABLE IF NOT EXISTS pro_mandates (
  mandate_id     TEXT PRIMARY KEY,
  book_id        TEXT NOT NULL REFERENCES pro_books(book_id),
  user_id        TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('owner','analyst','reviewer','client_viewer')),
  purpose        TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  grant_revision INTEGER NOT NULL DEFAULT 1,
  revoked_at     TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_mandates_user ON pro_mandates(user_id, book_id);
CREATE INDEX IF NOT EXISTS idx_pro_mandates_book ON pro_mandates(book_id);
-- Revoked access never reopens. A new grant is a new row.
CREATE TRIGGER IF NOT EXISTS pro_mandates_stay_revoked BEFORE UPDATE OF revoked_at ON pro_mandates
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at
BEGIN SELECT RAISE(ABORT, 'revoked_access_cannot_reopen'); END;

CREATE TABLE IF NOT EXISTS pro_reviews (
  review_id       TEXT PRIMARY KEY,
  book_id         TEXT NOT NULL REFERENCES pro_books(book_id),
  revision_digest TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('draft','submitted','changes_requested','rejected','approved','withdrawn','invalidated')),
  version         INTEGER NOT NULL DEFAULT 1,
  author_user_id  TEXT NOT NULL,
  assignee_user_id TEXT,
  updated_at      TEXT NOT NULL,
  UNIQUE (book_id, revision_digest)
);

-- Append-only transition log. A row can be deleted only while its whole book is
-- being erased. The insert guard also stops INSERT OR REPLACE, which removes the
-- old row without firing a delete trigger.
CREATE TABLE IF NOT EXISTS pro_review_events (
  event_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  review_id      TEXT NOT NULL REFERENCES pro_reviews(review_id),
  from_state     TEXT NOT NULL,
  to_state       TEXT NOT NULL,
  version        INTEGER NOT NULL,
  actor_user_id  TEXT NOT NULL,
  reason         TEXT,
  at             TEXT NOT NULL,
  UNIQUE (review_id, version)
);
CREATE TRIGGER IF NOT EXISTS pro_review_events_no_update BEFORE UPDATE ON pro_review_events
BEGIN SELECT RAISE(ABORT, 'pro_review_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pro_review_events_no_delete BEFORE DELETE ON pro_review_events
WHEN EXISTS (SELECT 1 FROM pro_reviews r JOIN pro_books b ON b.book_id = r.book_id WHERE r.review_id = OLD.review_id AND b.erasing = 0)
BEGIN SELECT RAISE(ABORT, 'pro_review_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pro_review_events_no_replace BEFORE INSERT ON pro_review_events
WHEN EXISTS (SELECT 1 FROM pro_review_events e WHERE e.event_id = NEW.event_id OR (e.review_id = NEW.review_id AND e.version = NEW.version))
BEGIN SELECT RAISE(ABORT, 'pro_review_events is append-only'); END;

CREATE TABLE IF NOT EXISTS pro_consent_receipts (
  receipt_id   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  book_id      TEXT,
  scope        TEXT NOT NULL CHECK (scope IN ('sync','client_share','ai','archive')),
  text_digest  TEXT NOT NULL,              -- digest of the exact consent wording shown
  granted_at   TEXT NOT NULL,
  revoked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_pro_consent_user ON pro_consent_receipts(user_id, scope);
CREATE INDEX IF NOT EXISTS idx_pro_consent_book ON pro_consent_receipts(book_id);
CREATE TRIGGER IF NOT EXISTS pro_consent_receipts_stay_revoked BEFORE UPDATE OF revoked_at ON pro_consent_receipts
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at
BEGIN SELECT RAISE(ABORT, 'revoked_access_cannot_reopen'); END;

CREATE TABLE IF NOT EXISTS pro_issue_jobs (
  job_id          TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_digest  TEXT NOT NULL,
  book_id         TEXT NOT NULL REFERENCES pro_books(book_id),
  review_id       TEXT NOT NULL REFERENCES pro_reviews(review_id),
  revision_digest TEXT NOT NULL,
  formats         TEXT NOT NULL,           -- JSON array
  archive         INTEGER NOT NULL DEFAULT 0,
  state           TEXT NOT NULL CHECK (state IN ('queued','rendering','signing','finalized','failed','unavailable','withdrawn','denied')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  usage_charged   INTEGER NOT NULL DEFAULT 0,
  lease_until     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_pro_issue_jobs_book ON pro_issue_jobs(book_id);
CREATE INDEX IF NOT EXISTS idx_pro_issue_jobs_review ON pro_issue_jobs(review_id);

CREATE TABLE IF NOT EXISTS pro_issued (
  artifact_id     TEXT PRIMARY KEY,
  job_id          TEXT NOT NULL REFERENCES pro_issue_jobs(job_id),
  book_id         TEXT NOT NULL,
  revision_digest TEXT NOT NULL,
  format          TEXT NOT NULL,
  object_key      TEXT,                    -- R2 key; NULL when archive consent was not given
  sha256          TEXT NOT NULL,
  manifest_json   TEXT NOT NULL,
  signature       TEXT NOT NULL,
  key_id          TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('issued','superseded','withdrawn')),
  replaced_by     TEXT,
  issued_at       TEXT NOT NULL,
  UNIQUE (job_id, format)
);
CREATE INDEX IF NOT EXISTS idx_pro_issued_book ON pro_issued(book_id);
-- An issued copy names exact bytes. A correction issues a new copy; it never
-- edits the old one. A withdrawn copy stays withdrawn.
CREATE TRIGGER IF NOT EXISTS pro_issued_is_fixed
BEFORE UPDATE OF artifact_id, job_id, book_id, revision_digest, format, object_key, sha256, manifest_json, signature, key_id, issued_at ON pro_issued
BEGIN SELECT RAISE(ABORT, 'issued_copy_is_fixed'); END;
CREATE TRIGGER IF NOT EXISTS pro_issued_stays_withdrawn BEFORE UPDATE OF status ON pro_issued
WHEN OLD.status = 'withdrawn' AND NEW.status <> 'withdrawn'
BEGIN SELECT RAISE(ABORT, 'revoked_access_cannot_reopen'); END;

CREATE TABLE IF NOT EXISTS pro_access_grants (
  grant_id      TEXT PRIMARY KEY,           -- the token's digest; the token itself is never stored
  artifact_id   TEXT NOT NULL REFERENCES pro_issued(artifact_id),
  book_id       TEXT NOT NULL,
  recipient_ref TEXT NOT NULL,              -- opaque recipient handle
  expires_at    TEXT NOT NULL,
  revoked_at    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_access_grants_artifact ON pro_access_grants(artifact_id);
CREATE INDEX IF NOT EXISTS idx_pro_access_grants_book ON pro_access_grants(book_id);
CREATE TRIGGER IF NOT EXISTS pro_access_grants_stay_revoked BEFORE UPDATE OF revoked_at ON pro_access_grants
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at
BEGIN SELECT RAISE(ABORT, 'revoked_access_cannot_reopen'); END;

CREATE TABLE IF NOT EXISTS pro_access_receipts (
  receipt_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id    TEXT NOT NULL,
  at          TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('served','not_modified','denied'))
);
CREATE INDEX IF NOT EXISTS idx_pro_access_receipts_grant ON pro_access_receipts(grant_id);

-- Revocations are logged separately so a restore from backup can replay them.
CREATE TABLE IF NOT EXISTS pro_revocation_log (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('grant','artifact','mandate','correction','consent')),  -- consent: ref_id is the receipt id (#751)
  ref_id     TEXT NOT NULL,
  at         TEXT NOT NULL,
  -- correction only: JSON {correction_id, replacement_id, reason}, so a restore re-links the superseded copy
  detail     TEXT
);
CREATE TRIGGER IF NOT EXISTS pro_revocation_log_no_update BEFORE UPDATE ON pro_revocation_log
BEGIN SELECT RAISE(ABORT, 'pro_revocation_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pro_revocation_log_no_delete BEFORE DELETE ON pro_revocation_log
BEGIN SELECT RAISE(ABORT, 'pro_revocation_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pro_revocation_log_no_replace BEFORE INSERT ON pro_revocation_log
WHEN EXISTS (SELECT 1 FROM pro_revocation_log l WHERE l.seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'pro_revocation_log is append-only'); END;

CREATE TABLE IF NOT EXISTS pro_corrections (
  correction_id  TEXT PRIMARY KEY,
  artifact_id    TEXT NOT NULL REFERENCES pro_issued(artifact_id),
  replacement_id TEXT REFERENCES pro_issued(artifact_id),
  kind           TEXT NOT NULL CHECK (kind IN ('correction','withdrawal')),
  reason         TEXT NOT NULL,
  at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_corrections_artifact ON pro_corrections(artifact_id);
CREATE INDEX IF NOT EXISTS idx_pro_corrections_replacement ON pro_corrections(replacement_id);
CREATE TABLE IF NOT EXISTS pro_notices (
  notice_id    TEXT PRIMARY KEY,
  correction_id TEXT NOT NULL REFERENCES pro_corrections(correction_id),
  grant_id     TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending','shown')),
  UNIQUE (correction_id, grant_id)
);

CREATE TABLE IF NOT EXISTS pro_schedules (
  schedule_id    TEXT PRIMARY KEY,
  book_id        TEXT NOT NULL,
  owner_user_id  TEXT NOT NULL,
  version        INTEGER NOT NULL DEFAULT 1,
  cadence        TEXT NOT NULL CHECK (cadence IN ('weekly','monthly','quarterly')),
  tz             TEXT NOT NULL,
  template_id    TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('active','paused','cancelled')),
  paused_reason  TEXT,
  last_success_cutoff TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_schedules_owner ON pro_schedules(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_pro_schedules_state ON pro_schedules(state);
CREATE TABLE IF NOT EXISTS pro_schedule_periods (
  schedule_id      TEXT NOT NULL,
  schedule_version INTEGER NOT NULL,
  book_id          TEXT NOT NULL,
  period_key       TEXT NOT NULL,
  cutoff           TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('draft_created','skipped','missed','paused')),
  draft_id         TEXT,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (book_id, schedule_id, schedule_version, period_key)
);
