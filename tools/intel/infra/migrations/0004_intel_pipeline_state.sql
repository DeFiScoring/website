-- tools/intel/infra/migrations/0004_intel_pipeline_state.sql  (INT-013, INT-016,
-- INT-017, INT-018, INT-006; #1081, #1084, #1085, #1086, #1074)
-- The processor Worker's shared state: quota counters, the quarantine
-- manifest, retention, the queue ledger, dead letters and the replay audit.
-- Until now these stores existed only in memory. The adapters are in
-- tools/intel/lib/d1-stores.mjs. The ingest Worker has no database (T17); it
-- keeps its request ids and quota in the quarantine bucket.
--
-- Conventions as in 0001: unix ms UTC integers, lowercase hex SHA-256, ei_
-- prefix. Append-only rows are guarded by triggers. Only quota counters may be
-- pruned.

-- INT-006: fixed-window counters for reviewers' requests. The key names the identity and the window.
CREATE TABLE IF NOT EXISTS ei_quota_counters (
  key        TEXT    PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 256),
  requests   INTEGER NOT NULL,
  bytes      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL                -- unix seconds: end of the window
);
CREATE INDEX IF NOT EXISTS idx_ei_quota_counters_expiry ON ei_quota_counters (expires_at);

-- INT-016: the quarantine manifest. ei_artifacts cannot hold these rows: its
-- object_key is sha256/<digest>, quarantine keys are quarantine/sha256/<digest>.
CREATE TABLE IF NOT EXISTS ei_quarantine_objects (
  digest           TEXT    PRIMARY KEY CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  bucket           TEXT    NOT NULL DEFAULT 'quarantine' CHECK (bucket = 'quarantine'),
  object_key       TEXT    NOT NULL CHECK (object_key = 'quarantine/sha256/' || digest),
  size_bytes       INTEGER NOT NULL CHECK (size_bytes >= 0),
  contract_version TEXT    NOT NULL,
  created_at       INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_objects_no_update BEFORE UPDATE ON ei_quarantine_objects
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_objects is immutable: same digest, same bytes'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_objects_no_delete BEFORE DELETE ON ei_quarantine_objects
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_objects is append-only'); END;

CREATE TABLE IF NOT EXISTS ei_quarantine_provenance (
  provenance_id    TEXT    PRIMARY KEY CHECK (provenance_id GLOB 'prov_*' AND length(provenance_id) = 37),
  digest           TEXT    NOT NULL REFERENCES ei_quarantine_objects (digest),
  repository       TEXT    NOT NULL,
  commit_sha       TEXT    NOT NULL CHECK (length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  workflow         TEXT    NOT NULL,
  run_id           TEXT    NOT NULL,          -- up to 20 digits, so text
  run_attempt      INTEGER NOT NULL CHECK (run_attempt >= 1),
  artifact         TEXT    NOT NULL,
  collector        TEXT    NOT NULL,          -- the verified key id
  declared_digest  TEXT    CHECK (declared_digest IS NULL OR length(declared_digest) = 64),
  contract_version TEXT    NOT NULL,
  recorded_at      INTEGER NOT NULL,
  signed_json      TEXT                       -- the signed request headers; NULL when the stored bytes are not the signed ones
);
CREATE INDEX IF NOT EXISTS idx_ei_quarantine_provenance_digest ON ei_quarantine_provenance (digest);
CREATE INDEX IF NOT EXISTS idx_ei_quarantine_provenance_source ON ei_quarantine_provenance (repository, run_id, run_attempt, artifact);
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_provenance_no_update BEFORE UPDATE ON ei_quarantine_provenance
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_provenance is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_provenance_no_delete BEFORE DELETE ON ei_quarantine_provenance
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_provenance is append-only'); END;

-- Which part of which collection a stored batch is. The collector splits a
-- large artifact; its parts are found here without reading any object, and
-- batches of an earlier collection are never looked at.
CREATE TABLE IF NOT EXISTS ei_quarantine_parts (
  provenance_id TEXT    PRIMARY KEY REFERENCES ei_quarantine_provenance (provenance_id),
  digest        TEXT    NOT NULL REFERENCES ei_quarantine_objects (digest),
  series        TEXT    NOT NULL CHECK (length(series) BETWEEN 1 AND 4000),
  part          INTEGER NOT NULL CHECK (part >= 1),
  total         INTEGER NOT NULL CHECK (total >= 2 AND part <= total)
);
CREATE INDEX IF NOT EXISTS idx_ei_quarantine_parts_series ON ei_quarantine_parts (series, part);
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_parts_no_update BEFORE UPDATE ON ei_quarantine_parts
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_parts is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_parts_no_delete BEFORE DELETE ON ei_quarantine_parts
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_parts is append-only'); END;

CREATE TABLE IF NOT EXISTS ei_quarantine_incidents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL,
  digest      TEXT    NOT NULL,               -- as reported: no object need exist
  object_key  TEXT    NOT NULL,
  detail      TEXT,
  recorded_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_incidents_no_update BEFORE UPDATE ON ei_quarantine_incidents
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_incidents is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_incidents_no_delete BEFORE DELETE ON ei_quarantine_incidents
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_incidents is append-only'); END;

-- INT-006: quarantined bytes that retention removed. The manifest rows above
-- stay; this says why their object is gone.
CREATE TABLE IF NOT EXISTS ei_quarantine_removals (
  digest     TEXT    PRIMARY KEY CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  reason     TEXT    NOT NULL,
  removed_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_removals_no_update BEFORE UPDATE ON ei_quarantine_removals
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_removals is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_quarantine_removals_no_delete BEFORE DELETE ON ei_quarantine_removals
BEGIN SELECT RAISE(ABORT, 'ei_quarantine_removals is append-only'); END;

-- A legal hold on one digest. Retention never removes a held object. A hold is
-- released, never deleted.
CREATE TABLE IF NOT EXISTS ei_retention_holds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  digest      TEXT    NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  reason      TEXT    NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  placed_by   TEXT    NOT NULL,
  placed_at   INTEGER NOT NULL,
  released_by TEXT,
  released_at INTEGER,
  CHECK ((released_by IS NULL) = (released_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_ei_retention_holds_digest ON ei_retention_holds (digest) WHERE released_at IS NULL;
CREATE TRIGGER IF NOT EXISTS trg_ei_retention_holds_release_only BEFORE UPDATE ON ei_retention_holds
WHEN OLD.released_at IS NOT NULL OR NEW.released_at IS NULL OR NEW.id <> OLD.id OR NEW.digest <> OLD.digest
  OR NEW.reason <> OLD.reason OR NEW.placed_by <> OLD.placed_by OR NEW.placed_at <> OLD.placed_at
BEGIN SELECT RAISE(ABORT, 'ei_retention_holds: a hold can only be released, once'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_retention_holds_no_delete BEFORE DELETE ON ei_retention_holds
BEGIN SELECT RAISE(ABORT, 'ei_retention_holds rows are never deleted'); END;

-- Where the periodic walk over the quarantine bucket got to.
CREATE TABLE IF NOT EXISTS ei_upkeep (
  name        TEXT    PRIMARY KEY,
  last_run_at INTEGER NOT NULL,
  after_key   TEXT                            -- NULL: start again from the first key
);

-- INT-017: one row per queue message id, bound to one effect for good.
CREATE TABLE IF NOT EXISTS ei_queue_messages (
  message_id    TEXT    PRIMARY KEY CHECK (length(message_id) BETWEEN 26 AND 36),
  effect_key    TEXT    NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  deliveries    INTEGER NOT NULL CHECK (deliveries >= 1)
);
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_messages_bound BEFORE UPDATE ON ei_queue_messages
WHEN NEW.message_id <> OLD.message_id OR NEW.effect_key <> OLD.effect_key
BEGIN SELECT RAISE(ABORT, 'ei_queue_messages: a message id stays bound to one effect'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_messages_no_delete BEFORE DELETE ON ei_queue_messages
BEGIN SELECT RAISE(ABORT, 'ei_queue_messages rows are never deleted'); END;

-- One row per unit of work ("admit this artifact under this provenance"). It
-- keeps the message, so work whose message was lost can be sent again.
CREATE TABLE IF NOT EXISTS ei_queue_effects (
  effect_key       TEXT    PRIMARY KEY,
  kind             TEXT    NOT NULL,
  digest           TEXT    NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  provenance_id    TEXT    NOT NULL,
  state            TEXT    NOT NULL CHECK (state IN ('received', 'processing', 'retry', 'done', 'dead')),
  attempts         INTEGER NOT NULL CHECK (attempts >= 0),
  owner            TEXT,
  lease_until      INTEGER,
  message_id       TEXT,
  body_json        TEXT,
  result_json      TEXT,
  last_error_class TEXT,
  last_error       TEXT,
  dead_reason      TEXT,
  replays          INTEGER NOT NULL DEFAULT 0 CHECK (replays BETWEEN 0 AND 3),
  first_seen_at    INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  done_at          INTEGER,
  CHECK ((state = 'processing') = (owner IS NOT NULL)),
  CHECK ((state = 'processing') = (lease_until IS NOT NULL)),
  CHECK ((state = 'done') = (done_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_ei_queue_effects_state ON ei_queue_effects (state, updated_at);
CREATE INDEX IF NOT EXISTS idx_ei_queue_effects_digest ON ei_queue_effects (digest);
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_effects_done BEFORE UPDATE ON ei_queue_effects
WHEN OLD.state = 'done'
BEGIN SELECT RAISE(ABORT, 'ei_queue_effects: done is final'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_effects_identity BEFORE UPDATE ON ei_queue_effects
WHEN NEW.effect_key <> OLD.effect_key OR NEW.kind <> OLD.kind OR NEW.digest <> OLD.digest OR NEW.provenance_id <> OLD.provenance_id
BEGIN SELECT RAISE(ABORT, 'ei_queue_effects: the unit of work never changes'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_effects_no_delete BEFORE DELETE ON ei_queue_effects
WHEN OLD.state <> 'received' OR OLD.attempts <> 0
BEGIN SELECT RAISE(ABORT, 'ei_queue_effects: only a row that was never claimed can be withdrawn'); END;

-- Replays of an effect. undone_at marks one whose message could not be sent.
CREATE TABLE IF NOT EXISTS ei_queue_replays (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  effect_key        TEXT    NOT NULL,
  message_id        TEXT    NOT NULL UNIQUE,
  replay_count      INTEGER NOT NULL CHECK (replay_count BETWEEN 1 AND 3),
  parent_message_id TEXT    NOT NULL,
  root_message_id   TEXT    NOT NULL,
  audit_id          TEXT,
  prior_json        TEXT,                     -- the effect row before the replay; NULL when there was none
  at                INTEGER NOT NULL,
  undone_at         INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ei_queue_replays_active ON ei_queue_replays (effect_key, replay_count) WHERE undone_at IS NULL;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_replays_undo_only BEFORE UPDATE ON ei_queue_replays
WHEN OLD.undone_at IS NOT NULL OR NEW.undone_at IS NULL OR NEW.id <> OLD.id OR NEW.effect_key <> OLD.effect_key
  OR NEW.message_id <> OLD.message_id OR NEW.replay_count <> OLD.replay_count OR NEW.parent_message_id <> OLD.parent_message_id
  OR NEW.root_message_id <> OLD.root_message_id OR NEW.audit_id IS NOT OLD.audit_id OR NEW.prior_json IS NOT OLD.prior_json OR NEW.at <> OLD.at
BEGIN SELECT RAISE(ABORT, 'ei_queue_replays: a replay can only be marked undone, once'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_replays_no_delete BEFORE DELETE ON ei_queue_replays
BEGIN SELECT RAISE(ABORT, 'ei_queue_replays rows are never deleted'); END;

CREATE TABLE IF NOT EXISTS ei_queue_attempts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  effect_key    TEXT    NOT NULL,
  message_id    TEXT,
  owner         TEXT,
  outcome       TEXT    NOT NULL,
  error_class   TEXT,
  error_message TEXT,
  at            INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_attempts_no_update BEFORE UPDATE ON ei_queue_attempts
BEGIN SELECT RAISE(ABORT, 'ei_queue_attempts is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_attempts_no_delete BEFORE DELETE ON ei_queue_attempts
BEGIN SELECT RAISE(ABORT, 'ei_queue_attempts is append-only'); END;

CREATE TABLE IF NOT EXISTS ei_queue_findings (
  kind          TEXT    NOT NULL,
  key           TEXT    NOT NULL,
  digest        TEXT,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
);
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_findings_no_update BEFORE UPDATE ON ei_queue_findings
BEGIN SELECT RAISE(ABORT, 'ei_queue_findings is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_findings_no_delete BEFORE DELETE ON ei_queue_findings
BEGIN SELECT RAISE(ABORT, 'ei_queue_findings is append-only'); END;

-- Dead letters: the record of every message that will not be processed.
CREATE TABLE IF NOT EXISTS ei_queue_dead_letters (
  dlq_id            TEXT    PRIMARY KEY,
  message_id        TEXT,
  effect_key        TEXT,
  poison            INTEGER NOT NULL CHECK (poison IN (0, 1)),
  body_json         TEXT,
  raw               TEXT,                     -- redacted and truncated
  reason            TEXT    NOT NULL,
  error_class       TEXT,
  error_message     TEXT,
  attempts          INTEGER NOT NULL,
  platform_attempts INTEGER,
  first_seen_at     INTEGER NOT NULL,
  last_seen_at      INTEGER NOT NULL,
  dead_at           INTEGER NOT NULL,
  state             TEXT    NOT NULL CHECK (state IN ('dead', 'replayed', 'superseded')),
  replayed_by       TEXT,
  replayed_at       INTEGER,
  replay_message_id TEXT,
  CHECK ((state = 'replayed') = (replayed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_ei_queue_dead_letters_state ON ei_queue_dead_letters (state, dead_at);
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_dead_letters_replayed BEFORE UPDATE ON ei_queue_dead_letters
WHEN OLD.state = 'replayed' OR NEW.dlq_id <> OLD.dlq_id
BEGIN SELECT RAISE(ABORT, 'ei_queue_dead_letters: a replayed record never changes'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_dead_letters_no_delete BEFORE DELETE ON ei_queue_dead_letters
BEGIN SELECT RAISE(ABORT, 'ei_queue_dead_letters rows are never deleted'); END;

CREATE TABLE IF NOT EXISTS ei_queue_audit (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  action         TEXT    NOT NULL,
  actor_role     TEXT    NOT NULL,
  actor_id       TEXT,
  at             INTEGER NOT NULL,
  reason         TEXT,
  message_id     TEXT,
  effect_key     TEXT,
  prior_state    TEXT,                        -- JSON
  replay_count   INTEGER,
  new_message_id TEXT,
  outcome        TEXT,
  step           TEXT
);
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_audit_no_update BEFORE UPDATE ON ei_queue_audit
BEGIN SELECT RAISE(ABORT, 'ei_queue_audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ei_queue_audit_no_delete BEFORE DELETE ON ei_queue_audit
BEGIN SELECT RAISE(ABORT, 'ei_queue_audit is append-only'); END;

INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (4, '0004_intel_pipeline_state', 'quotas, quarantine manifest, retention, queue ledger, dead letters, replay audit');
