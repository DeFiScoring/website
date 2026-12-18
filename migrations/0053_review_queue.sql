-- 0053 · Review queue items and their history (#235). Slot allocated by
-- session 03 in the contract index (PR 956); the #200 ledger post is pending.
--
-- The D1 home for the review queue that worker/lib/review-queue.js describes
-- and worker/lib/reviewer-store.js holds in memory. This slice carries what the
-- scheduled producers need (worker/lib/review-queue-producers.js): items and
-- an append-only, hash-chained history. Reports and incidents stay with the
-- full reviewer-store adapter.
--
-- One active item per cause: a second open or claimed item for the same
-- cause_key is refused by the unique partial index, so two producers racing
-- on one cause leave one item. Items are never deleted; state changes go
-- through the reviewer API with compare-and-set on `version`.
-- History rows can be neither updated nor deleted.

CREATE TABLE IF NOT EXISTS review_queue_items (
  id              TEXT    PRIMARY KEY CHECK (id GLOB 'rqi_*'),
  type            TEXT    NOT NULL,
  subject_id      TEXT    NOT NULL CHECK (length(subject_id) > 0),
  cause_key       TEXT    NOT NULL CHECK (length(cause_key) > 0),
  reason          TEXT    NOT NULL CHECK (length(reason) > 0),
  source          TEXT    NOT NULL CHECK (length(source) > 0),
  links_json      TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(links_json) AND json_type(links_json) = 'object'),
  created_at      INTEGER NOT NULL,
  due_at          INTEGER,
  state           TEXT    NOT NULL CHECK (state IN ('open', 'claimed', 'resolved', 'dismissed')),
  holder_json     TEXT    CHECK (holder_json IS NULL OR json_valid(holder_json)),
  resolution_json TEXT    CHECK (resolution_json IS NULL OR json_valid(resolution_json)),
  version         INTEGER NOT NULL CHECK (version >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_queue_items_one_active_cause
  ON review_queue_items (cause_key) WHERE state IN ('open', 'claimed');
CREATE INDEX IF NOT EXISTS review_queue_items_by_cause ON review_queue_items (cause_key);
CREATE INDEX IF NOT EXISTS review_queue_items_by_state ON review_queue_items (state, due_at);

-- Same chain as MemoryReviewerStore.append: entry_hash = sha256 of the
-- canonical JSON of { seq, ref, prev_hash, entry }; the first prev_hash is
-- sha256: followed by 64 zeros.
CREATE TABLE IF NOT EXISTS review_queue_history (
  seq         INTEGER PRIMARY KEY CHECK (seq >= 1),
  ref         TEXT    NOT NULL,
  entry_json  TEXT    NOT NULL CHECK (json_valid(entry_json)),
  prev_hash   TEXT    NOT NULL CHECK (prev_hash GLOB 'sha256:*'),
  entry_hash  TEXT    NOT NULL UNIQUE CHECK (entry_hash GLOB 'sha256:*')
);
CREATE INDEX IF NOT EXISTS review_queue_history_by_ref ON review_queue_history (ref, seq);

CREATE TRIGGER IF NOT EXISTS review_queue_history_no_update
  BEFORE UPDATE ON review_queue_history
BEGIN
  SELECT RAISE(ABORT, 'review_queue_history is append-only');
END;
CREATE TRIGGER IF NOT EXISTS review_queue_history_no_delete
  BEFORE DELETE ON review_queue_history
BEGIN
  SELECT RAISE(ABORT, 'review_queue_history is append-only');
END;
CREATE TRIGGER IF NOT EXISTS review_queue_items_no_delete
  BEFORE DELETE ON review_queue_items
BEGIN
  SELECT RAISE(ABORT, 'review_queue_items are never deleted');
END;
