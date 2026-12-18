-- Proposed migration: pro_reports (#779, #780, #781, #782). NOT a migration yet:
-- the number is allocated on #200 and the file moves to migrations/ then.
-- Additive only. Personal Pro reports (#774–#778) need none of these tables:
-- they are local. Tables hold client books, review, opted-in issuance,
-- recipient access, corrections and schedules.

CREATE TABLE IF NOT EXISTS pro_books (
  book_id        TEXT PRIMARY KEY,          -- opaque, never an address or a client name
  org_id         TEXT NOT NULL,
  owner_user_id  TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('personal','client')),
  client_alias   TEXT,                      -- tenant-local label, never returned across orgs
  purpose        TEXT NOT NULL CHECK (purpose IN ('personal_review','client_review','research')),
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_books_org ON pro_books(org_id);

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

-- Append-only transition log.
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

CREATE TABLE IF NOT EXISTS pro_access_grants (
  grant_id      TEXT PRIMARY KEY,           -- the token's digest; the token itself is never stored
  artifact_id   TEXT NOT NULL REFERENCES pro_issued(artifact_id),
  book_id       TEXT NOT NULL,
  recipient_ref TEXT NOT NULL,              -- opaque recipient handle
  expires_at    TEXT NOT NULL,
  revoked_at    TEXT,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pro_access_receipts (
  receipt_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id    TEXT NOT NULL,
  at          TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('served','not_modified','denied'))
);
-- Revocations are logged separately so a restore from backup can replay them.
CREATE TABLE IF NOT EXISTS pro_revocation_log (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('grant','artifact','mandate','correction','consent')),  -- consent: ref_id is the receipt id (#751)
  ref_id     TEXT NOT NULL,
  at         TEXT NOT NULL,
  -- correction only: JSON {correction_id, replacement_id, reason}, so a restore re-links the superseded copy
  detail     TEXT
);
CREATE TABLE IF NOT EXISTS pro_corrections (
  correction_id  TEXT PRIMARY KEY,
  artifact_id    TEXT NOT NULL REFERENCES pro_issued(artifact_id),
  replacement_id TEXT REFERENCES pro_issued(artifact_id),
  kind           TEXT NOT NULL CHECK (kind IN ('correction','withdrawal')),
  reason         TEXT NOT NULL,
  at             TEXT NOT NULL
);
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
