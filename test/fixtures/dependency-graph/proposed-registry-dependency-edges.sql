-- PROPOSAL (#517), not a migration. S03 allocates the slot; S07 owns the
-- registry schema this sits beside. No production D1 has run this.
--
-- A side table next to registry_relationships (0018), so 0018's kind CHECK
-- and its rows stay as they are. Same id GLOBs, provenance columns,
-- close-never-delete rule and immutability triggers as 0018.
CREATE TABLE IF NOT EXISTS registry_dependency_edges (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  kind                TEXT    NOT NULL CHECK (kind IN ('priced_by','collateralised_by','governed_by','settles_on','depends_on')),
  from_id             TEXT    NOT NULL CHECK (from_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR from_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR from_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  to_id               TEXT    NOT NULL CHECK (to_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  dependency_type     TEXT    CHECK (dependency_type IS NULL OR dependency_type IN ('bridge','custodian','sequencer','upstream_protocol','issuer','oracle')),
  state               TEXT    NOT NULL DEFAULT 'current' CHECK (state IN ('current','closed','disputed')),
  valid_from          INTEGER NOT NULL,
  valid_to            INTEGER,
  closed_at           INTEGER,
  basis               TEXT    NOT NULL CHECK (basis IN ('observed','source_declared','steward_reviewed')),
  inferred            INTEGER NOT NULL DEFAULT 0 CHECK (inferred IN (0,1)),
  criticality         TEXT    NOT NULL DEFAULT 'unknown' CHECK (criticality IN ('required','substitutable','unknown')),
  criticality_reason  TEXT,
  confidence          TEXT    NOT NULL DEFAULT 'unknown' CHECK (confidence IN ('high','medium','low','unknown')),
  exposure_amount     TEXT    CHECK (exposure_amount IS NULL OR (exposure_amount <> '' AND exposure_amount NOT GLOB '*[^0-9.]*' AND exposure_amount NOT GLOB '.*' AND exposure_amount NOT GLOB '*.' AND length(exposure_amount) - length(replace(exposure_amount, '.', '')) <= 1)),
  exposure_unit       TEXT,
  exposure_source_ref TEXT,
  exposure_as_of      INTEGER,
  review_due_at       INTEGER,
  source_ref          TEXT    NOT NULL CHECK (length(trim(source_ref)) > 0),
  observed_at         INTEGER NOT NULL,
  recorded_at         INTEGER NOT NULL,
  recorded_by         TEXT    NOT NULL,
  evidence_locator    TEXT    NOT NULL CHECK (length(trim(evidence_locator)) > 0),
  evidence_hash       TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK ((state = 'closed') = (valid_to IS NOT NULL)),
  CHECK (from_id <> to_id),
  CHECK ((kind = 'depends_on') = (dependency_type IS NOT NULL)),
  CHECK (NOT (inferred = 1 AND basis = 'observed')),
  CHECK (criticality = 'unknown' OR criticality_reason IS NOT NULL),
  CHECK ((exposure_amount IS NULL) = (exposure_unit IS NULL) AND (exposure_amount IS NULL) = (exposure_source_ref IS NULL) AND (exposure_amount IS NULL) = (exposure_as_of IS NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_dependency_edges_no_delete BEFORE DELETE ON registry_dependency_edges
BEGIN SELECT RAISE(ABORT, 'registry_dependency_edges: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_dependency_edges_immutable BEFORE UPDATE ON registry_dependency_edges
WHEN OLD.valid_to IS NOT NULL OR
       NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.from_id IS NOT OLD.from_id OR NEW.to_id IS NOT OLD.to_id OR
       NEW.dependency_type IS NOT OLD.dependency_type OR NEW.valid_from IS NOT OLD.valid_from OR
       NEW.basis IS NOT OLD.basis OR NEW.inferred IS NOT OLD.inferred OR
       NEW.source_ref IS NOT OLD.source_ref OR NEW.observed_at IS NOT OLD.observed_at OR NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR NEW.evidence_locator IS NOT OLD.evidence_locator OR NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_dependency_edges: closed rows and identity/provenance columns are immutable'); END;

CREATE UNIQUE INDEX IF NOT EXISTS uq_registry_dependency_edges_current
  ON registry_dependency_edges (kind, from_id, to_id, ifnull(dependency_type, '')) WHERE state = 'current';
CREATE INDEX IF NOT EXISTS idx_registry_dependency_edges_from ON registry_dependency_edges (from_id, valid_from);
CREATE INDEX IF NOT EXISTS idx_registry_dependency_edges_to   ON registry_dependency_edges (to_id, valid_from);
