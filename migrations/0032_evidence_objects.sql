-- 0032_evidence_objects.sql — evidence store manifest (#196).
--
-- One row per stored object, written by worker/lib/evidence-store.js through
-- the D1 adapter in worker/lib/evidence-runtime.js. Columns are exactly the
-- manifest row that module builds. The bytes live in R2 under `key`
-- (<prefix>sha256/<2 hex>/<64 hex>); the row is inserted with
-- ON CONFLICT(ref) DO NOTHING, so a second write of the same bytes is a no-op.
--
-- Rows are immutable except for one transition, stored -> expired, made by the
-- lifecycle rule (expire()), which records the rule, the reason and the time
-- and keeps the row as a tombstone. The triggers below refuse any other
-- update and every delete, so an expired hash cannot be silently recreated
-- and evidence cannot be rewritten in place.
--
-- Never stored here: a credential (request_identity is the credential-free
-- identity from request-identity.js) or a wallet-scoped response.
-- Slot registered on #200 (0032 was taken by #359). Additive only.
CREATE TABLE IF NOT EXISTS evidence_objects (
  ref               TEXT PRIMARY KEY CHECK (ref GLOB 'sha256:*' AND length(ref) = 71),
  key               TEXT NOT NULL UNIQUE,
  cls               TEXT NOT NULL CHECK (cls IN ('evidence', 'artifacts', 'replay')),
  size              INTEGER NOT NULL CHECK (size >= 0),
  state             TEXT NOT NULL DEFAULT 'stored' CHECK (state IN ('stored', 'expired')),
  request_identity  TEXT,
  response_status   INTEGER,
  evidence_type     TEXT,
  sub_kind          TEXT,
  source_id         TEXT,
  licence_id        TEXT,
  licence_class     TEXT,
  observed_at       TEXT,
  ingested_at       TEXT NOT NULL,
  tombstone_rule    TEXT,
  tombstone_reason  TEXT,
  expired_at        TEXT,
  CHECK (state = 'stored' OR (tombstone_rule IS NOT NULL AND tombstone_reason IS NOT NULL AND expired_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_evidence_objects_source ON evidence_objects (source_id, observed_at);

CREATE TRIGGER IF NOT EXISTS evidence_objects_no_delete
BEFORE DELETE ON evidence_objects
BEGIN
  SELECT RAISE(ABORT, 'evidence_objects rows are never deleted; expire() leaves a tombstone');
END;

CREATE TRIGGER IF NOT EXISTS evidence_objects_tombstone_only
BEFORE UPDATE ON evidence_objects
WHEN NOT (
  OLD.state = 'stored' AND NEW.state = 'expired'
  AND NEW.ref IS OLD.ref AND NEW.key IS OLD.key AND NEW.cls IS OLD.cls AND NEW.size IS OLD.size
  AND NEW.request_identity IS OLD.request_identity AND NEW.response_status IS OLD.response_status
  AND NEW.evidence_type IS OLD.evidence_type AND NEW.sub_kind IS OLD.sub_kind
  AND NEW.source_id IS OLD.source_id AND NEW.licence_id IS OLD.licence_id AND NEW.licence_class IS OLD.licence_class
  AND NEW.observed_at IS OLD.observed_at AND NEW.ingested_at IS OLD.ingested_at
)
BEGIN
  SELECT RAISE(ABORT, 'evidence_objects: the only permitted change is stored -> expired');
END;
