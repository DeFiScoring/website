-- 0034 · Risk overrides (#184, overrides slice). Slot requested on #200.
--
-- An override can only make a published rating less favourable or absent:
--   withhold      → the item is withheld with reason override_withholding
--   cap_dimension → the dimension's severity is at least `min_severity`
-- No kind can raise favourability. Every override names a reason code, a
-- free-text reason, at least one evidence reference, an approval reference and
-- an expiry after its start; renewal is a new record. An override applies only
-- if its audit row was written (fail closed). Revocation is an event.
-- Excluding an observation or source is a later slice (needs #175 feature
-- recomputation); it is not representable here.

CREATE TABLE IF NOT EXISTS risk_overrides (
  override_id     TEXT PRIMARY KEY CHECK (override_id GLOB 'ovr_*'),
  subject_type    TEXT NOT NULL,
  subject_id      TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('withhold','cap_dimension')),
  dimension_key   TEXT,
  min_severity    INTEGER,
  reason_code     TEXT NOT NULL CHECK (reason_code IN ('material_incident','source_dispute','issuer_disclosure_pending','legal_or_regulatory_action','data_defect_under_review','model_defect_under_review')),
  reason_text     TEXT NOT NULL CHECK (length(trim(reason_text)) > 0),
  evidence_refs_json TEXT NOT NULL CHECK (json_valid(evidence_refs_json) AND json_type(evidence_refs_json) = 'array' AND json_array_length(evidence_refs_json) >= 1),
  actor_role      TEXT NOT NULL CHECK (length(actor_role) > 0),
  approval_ref    TEXT NOT NULL CHECK (length(approval_ref) > 0),
  starts_at       TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  review_by       TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  CHECK (julianday(expires_at) > julianday(starts_at)),
  CHECK (julianday(review_by) >= julianday(starts_at) AND julianday(review_by) <= julianday(expires_at)),
  CHECK ((kind = 'cap_dimension') = (dimension_key IS NOT NULL AND min_severity IS NOT NULL)),
  CHECK (min_severity IS NULL OR (min_severity BETWEEN 0 AND 100))
);
CREATE INDEX IF NOT EXISTS risk_overrides_by_subject ON risk_overrides (subject_type, subject_id, starts_at);

-- Written in the same batch as the override; application requires it.
CREATE TABLE IF NOT EXISTS risk_override_audit (
  override_id     TEXT NOT NULL UNIQUE REFERENCES risk_overrides(override_id),
  record_hash     TEXT NOT NULL CHECK (length(record_hash) = 64),
  actor_role      TEXT NOT NULL,
  at              TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS risk_override_events (
  event_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  override_id     TEXT NOT NULL REFERENCES risk_overrides(override_id),
  event           TEXT NOT NULL CHECK (event IN ('revoked')),
  actor_role      TEXT NOT NULL,
  reason          TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  at              TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS risk_overrides_no_update BEFORE UPDATE ON risk_overrides BEGIN SELECT RAISE(ABORT, 'risk_overrides: append-only; renew with a new record'); END;
CREATE TRIGGER IF NOT EXISTS risk_overrides_no_delete BEFORE DELETE ON risk_overrides BEGIN SELECT RAISE(ABORT, 'risk_overrides: append-only'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_audit_no_update BEFORE UPDATE ON risk_override_audit BEGIN SELECT RAISE(ABORT, 'risk_override_audit: append-only'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_audit_no_delete BEFORE DELETE ON risk_override_audit BEGIN SELECT RAISE(ABORT, 'risk_override_audit: append-only'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_events_no_update BEFORE UPDATE ON risk_override_events BEGIN SELECT RAISE(ABORT, 'risk_override_events: append-only'); END;
CREATE TRIGGER IF NOT EXISTS risk_override_events_no_delete BEFORE DELETE ON risk_override_events BEGIN SELECT RAISE(ABORT, 'risk_override_events: append-only'); END;
