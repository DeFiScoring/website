-- 0032_evidence_objects.sql — immutable evidence store manifest (#196).
--
-- One row per stored object. The bytes live in R2 (binding EVIDENCE_BUCKET)
-- under a content-addressed key: <prefix>/<sha256[0:2]>/<sha256>. Writes are
-- create-only and a second write of the same bytes is a no-op, so the row
-- is inserted with INSERT OR IGNORE on the hash. Nothing updates a row
-- except the lifecycle rule, which marks it 'expired' with a reason and
-- keeps it as a tombstone.
--
-- Never stored: a credential (the request identity is safeLocator() plus a
-- hash of the parameter values), or a wallet-scoped response (asset-level
-- evidence only in M1).
-- Additive only.
CREATE TABLE IF NOT EXISTS evidence_objects (
  sha256          TEXT PRIMARY KEY,               -- hex of the stored bytes
  object_key      TEXT NOT NULL UNIQUE,
  class           TEXT NOT NULL CHECK (class IN ('evidence', 'artifacts', 'replay')),
  size            INTEGER NOT NULL,
  evidence_type   TEXT,                           -- #194 taxonomy
  sub_kind        TEXT,
  source_id       TEXT,
  licence_id      TEXT NOT NULL DEFAULT 'unregistered',
  request_locator TEXT,                           -- safeLocator(): method host path ?sorted non-secret params
  param_hash      TEXT,                           -- sha256 of the locator; secrets never enter it
  response_status INTEGER,
  observed_at     INTEGER,
  ingested_at     INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored', 'expired')),
  expired_at      INTEGER,
  expired_reason  TEXT
);

CREATE INDEX IF NOT EXISTS idx_evidence_objects_source ON evidence_objects (source_id, observed_at);
