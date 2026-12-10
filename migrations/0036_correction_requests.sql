-- 0036_correction_requests.sql — corrections intake and steward actions (#158).
-- Slot 0036 requested in #200. Contract: docs/methodology/corrections.md.
--
-- Two append-only tables. A request is written once at intake; every state
-- change is a new row in correction_actions, so the handling history of a
-- request is its action rows in order and its current state is the latest.
-- Nothing here edits registry history: an accepted correction names the
-- #152 lifecycle event (registry_events.event_key) that applied it.
--
-- Not prefixed registry_: these rows are reports and decisions about the
-- registry, not registry facts with source provenance (test/registry.mjs
-- requires provenance columns on every registry_ table).
--
-- reporter_contact is private: it is never selected by a public read
-- (worker/lib/corrections.js) and test/corrections.mjs checks every
-- serialized public response for it.

CREATE TABLE IF NOT EXISTS correction_requests (
  request_id      TEXT    PRIMARY KEY CHECK (request_id GLOB 'crq_*' AND length(request_id) = 30),
  subject_type    TEXT    NOT NULL CHECK (subject_type IN ('asset','nft_collection','deployment','entity','protocol')),
  subject_id      TEXT    NOT NULL,
  field           TEXT    NOT NULL CHECK (field IN ('identity','ticker','display_name','legal_name','issuer','class',
                                                    'deployment','supply','inclusion','relationship','other')),
  claimed_value   TEXT    CHECK (claimed_value IS NULL OR length(claimed_value) <= 2000),
  evidence_links  TEXT    NOT NULL CHECK (json_valid(evidence_links) AND json_type(evidence_links) = 'array'),
  note            TEXT    CHECK (note IS NULL OR length(note) <= 4000),   -- stored inert, never published
  reporter_kind   TEXT    NOT NULL CHECK (reporter_kind IN ('anonymous','self-declared-issuer','self-declared-other')),
  reporter_contact TEXT   CHECK (reporter_contact IS NULL OR length(reporter_contact) <= 200), -- PRIVATE
  duplicate_of    TEXT    REFERENCES correction_requests(request_id),
  payload_hash    TEXT    NOT NULL CHECK (length(payload_hash) = 64),
  received_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_correction_requests_subject ON correction_requests (subject_id, received_at);

CREATE TRIGGER IF NOT EXISTS trg_correction_requests_no_update BEFORE UPDATE ON correction_requests
BEGIN SELECT RAISE(ABORT, 'correction_requests is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_correction_requests_no_delete BEFORE DELETE ON correction_requests
BEGIN SELECT RAISE(ABORT, 'correction_requests is append-only'); END;

CREATE TABLE IF NOT EXISTS correction_actions (
  action_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id       TEXT    NOT NULL REFERENCES correction_requests(request_id),
  state            TEXT    NOT NULL CHECK (state IN ('received','needs-evidence','under-review','accepted','rejected','duplicate','withdrawn')),
  actor_kind       TEXT    NOT NULL CHECK (actor_kind IN ('intake','steward','reporter')),
  actor            TEXT    NOT NULL,                  -- 'intake', 'steward:<id>' (#117), or 'reporter'
  reason           TEXT,                              -- reason category; required for rejected / needs-evidence / duplicate
  evidence         TEXT    CHECK (evidence IS NULL OR json_valid(evidence)),
  disputed         INTEGER NOT NULL DEFAULT 0 CHECK (disputed IN (0,1)),
  lifecycle_event_key TEXT,                           -- registry_events.event_key that applied an accepted correction
  restatement_ref  TEXT,                              -- e.g. a rank snapshot restated because of it (#165)
  recorded_at      INTEGER NOT NULL,
  CHECK (state <> 'accepted' OR lifecycle_event_key IS NOT NULL),
  CHECK (state NOT IN ('rejected','needs-evidence','duplicate') OR reason IS NOT NULL),
  CHECK (actor_kind <> 'steward' OR actor GLOB 'steward:?*')
);

CREATE INDEX IF NOT EXISTS idx_correction_actions_request ON correction_actions (request_id, action_id);
CREATE INDEX IF NOT EXISTS idx_correction_actions_state ON correction_actions (state, recorded_at);

CREATE TRIGGER IF NOT EXISTS trg_correction_actions_no_update BEFORE UPDATE ON correction_actions
BEGIN SELECT RAISE(ABORT, 'correction_actions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_correction_actions_no_delete BEFORE DELETE ON correction_actions
BEGIN SELECT RAISE(ABORT, 'correction_actions is append-only'); END;
