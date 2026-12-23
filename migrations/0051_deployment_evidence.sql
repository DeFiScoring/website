-- 0051: deployment-level control and audit evidence (#506).
-- Slot allocated on #200 (ledger entry in docs/contract-index.json).
-- Contract: docs/data-contracts/deployment-evidence.md, section 8. The store
-- is worker/lib/deployment-evidence-d1.js.
--
-- Additive only: three new tables. registry_control_facets and
-- registry_deployments are not read or changed. Deployment and audit rows are
-- closed, never deleted or edited; control observations are append-only. An
-- unknown is stored as 'unknown', never as NULL, zero or an empty string.
-- Nothing writes these tables until a reviewed source is wired.

CREATE TABLE IF NOT EXISTS protocol_deployments (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  protocol_id               TEXT    NOT NULL CHECK (protocol_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*' AND length(protocol_id) = 30),
  chain_id                  TEXT    NOT NULL,              -- CAIP-2
  address                   TEXT    NOT NULL,
  deployment_id             TEXT    CHECK (deployment_id IS NULL OR (deployment_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' AND length(deployment_id) = 30)),
  role_label                TEXT    NOT NULL,              -- 'unknown' when not stated
  proxy_pattern             TEXT    NOT NULL CHECK (proxy_pattern IN ('not_a_proxy','eip1967','transparent','uups','beacon','diamond','custom','unknown')),
  implementation_address    TEXT    NOT NULL,              -- address | 'unknown' | 'not_applicable'
  implementation_code_hash  TEXT    NOT NULL,              -- 64 hex | 'unknown'
  implementation_commit     TEXT    NOT NULL,              -- 7-40 hex | 'unknown'
  implementation_changed_at TEXT    NOT NULL,              -- ISO-8601 | 'unknown'
  source_verification_state TEXT    NOT NULL CHECK (source_verification_state IN ('verified_exact','verified_partial','not_verified','unknown')),
  source_verification_named_source TEXT,
  tombstoned_at             INTEGER,                      -- set only in the same write that closes the row
  valid_from                INTEGER NOT NULL,
  valid_to                  INTEGER,
  closed_at                 INTEGER,
  closed_by                 TEXT,                         -- source_ref of the evidence that closed the row
  source_ref                TEXT    NOT NULL,
  observed_at               INTEGER NOT NULL,
  recorded_at               INTEGER NOT NULL,
  recorded_by               TEXT    NOT NULL,
  evidence_locator          TEXT    NOT NULL,
  evidence_hash             TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK ((proxy_pattern = 'not_a_proxy') = (implementation_address = 'not_applicable')),
  CHECK (tombstoned_at IS NULL OR valid_to IS NOT NULL),
  CHECK (recorded_at >= observed_at),
  CHECK (source_verification_state = 'unknown' OR source_verification_named_source IS NOT NULL),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL) AND (valid_to IS NULL) = (closed_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_protocol_deployments_open
  ON protocol_deployments (protocol_id, chain_id, address) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS idx_protocol_deployments_history
  ON protocol_deployments (protocol_id, chain_id, address, recorded_at);
-- INSERT OR REPLACE would delete the open row without firing the delete trigger.
CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_one_open BEFORE INSERT ON protocol_deployments
WHEN EXISTS (SELECT 1 FROM protocol_deployments WHERE id = NEW.id)
  OR (NEW.valid_to IS NULL AND EXISTS (SELECT 1 FROM protocol_deployments
    WHERE protocol_id = NEW.protocol_id AND chain_id = NEW.chain_id AND address = NEW.address AND valid_to IS NULL))
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: close the open row before opening another'); END;
-- Late evidence never reopens the past: a new row starts at or after every
-- closed row's end, and after the date a deployment was retired.
CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_no_overlap BEFORE INSERT ON protocol_deployments
WHEN EXISTS (SELECT 1 FROM protocol_deployments
    WHERE protocol_id = NEW.protocol_id AND chain_id = NEW.chain_id AND address = NEW.address
      AND (valid_to > NEW.valid_from OR tombstoned_at >= NEW.valid_from))
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: overlaps a closed row'); END;
-- Nor may a row that is inserted already closed run into the open one.
CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_no_overlap_open BEFORE INSERT ON protocol_deployments
WHEN EXISTS (SELECT 1 FROM protocol_deployments
    WHERE protocol_id = NEW.protocol_id AND chain_id = NEW.chain_id AND address = NEW.address AND valid_to IS NULL AND valid_from < NEW.valid_to)
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: overlaps the open row'); END;

CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_no_delete BEFORE DELETE ON protocol_deployments
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: rows are closed, never deleted'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_immutable BEFORE UPDATE ON protocol_deployments
WHEN OLD.valid_to IS NOT NULL
  OR NEW.id IS NOT OLD.id
  OR NEW.protocol_id IS NOT OLD.protocol_id
  OR NEW.chain_id IS NOT OLD.chain_id
  OR NEW.address IS NOT OLD.address
  OR NEW.deployment_id IS NOT OLD.deployment_id
  OR NEW.role_label IS NOT OLD.role_label
  OR NEW.proxy_pattern IS NOT OLD.proxy_pattern
  OR NEW.implementation_address IS NOT OLD.implementation_address
  OR NEW.implementation_code_hash IS NOT OLD.implementation_code_hash
  OR NEW.implementation_commit IS NOT OLD.implementation_commit
  OR NEW.implementation_changed_at IS NOT OLD.implementation_changed_at
  OR NEW.source_verification_state IS NOT OLD.source_verification_state
  OR NEW.source_verification_named_source IS NOT OLD.source_verification_named_source
  OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.source_ref IS NOT OLD.source_ref
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.evidence_locator IS NOT OLD.evidence_locator
  OR NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: a closed row, and every column except the closing ones, is immutable'); END;

CREATE TABLE IF NOT EXISTS protocol_control_observations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  protocol_id      TEXT    NOT NULL CHECK (protocol_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*' AND length(protocol_id) = 30),
  chain_id         TEXT    NOT NULL,
  address          TEXT    NOT NULL,
  facet            TEXT    NOT NULL CHECK (facet IN ('upgrade_authority','admin_role','multisig_threshold','signer_count','timelock_delay','pause_power','emergency_power')),
  value_state      TEXT    NOT NULL CHECK (value_state IN ('value','none','unknown')),   -- none != unknown (#151)
  value            TEXT,
  holder_type      TEXT    CHECK (holder_type IS NULL OR holder_type IN ('eoa','multisig','governance','timelock','contract','unknown')),
  source_class     TEXT    NOT NULL CHECK (source_class IN ('chain_state','chain_index','market_feed','protocol_aggregate','marketplace','issuer_disclosure','curated_research','derived')),
  source_ref       TEXT    NOT NULL,
  observed_at      INTEGER NOT NULL,
  recorded_at      INTEGER NOT NULL,
  recorded_by      TEXT    NOT NULL,
  evidence_locator TEXT    NOT NULL,
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  closes_prior     INTEGER NOT NULL DEFAULT 0 CHECK (closes_prior IN (0,1)),   -- 1: a #508 control event closes earlier views (contract 1.1.0)
  CHECK ((value_state = 'value') = (value IS NOT NULL)),
  CHECK (recorded_at >= observed_at)
);
CREATE INDEX IF NOT EXISTS idx_protocol_control_observations_fact
  ON protocol_control_observations (protocol_id, chain_id, address, facet, recorded_at);
CREATE TRIGGER IF NOT EXISTS trg_protocol_control_observations_no_replace BEFORE INSERT ON protocol_control_observations
WHEN EXISTS (SELECT 1 FROM protocol_control_observations WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'protocol_control_observations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_control_observations_no_delete BEFORE DELETE ON protocol_control_observations
BEGIN SELECT RAISE(ABORT, 'protocol_control_observations: append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_control_observations_no_update BEFORE UPDATE ON protocol_control_observations
BEGIN SELECT RAISE(ABORT, 'protocol_control_observations: append-only'); END;

CREATE TABLE IF NOT EXISTS protocol_audit_records (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  protocol_id            TEXT    NOT NULL CHECK (protocol_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*' AND length(protocol_id) = 30),
  auditor                TEXT    NOT NULL,
  report_ref             TEXT    NOT NULL,
  report_sha256          TEXT    NOT NULL CHECK (report_sha256 = 'unknown' OR (length(report_sha256) = 64 AND report_sha256 NOT GLOB '*[^0-9a-f]*')),
  report_date            TEXT    NOT NULL,
  scope_as_stated        TEXT    NOT NULL,
  not_reviewed_as_stated TEXT    NOT NULL,
  audited_commit         TEXT    NOT NULL,                -- 7-40 hex | 'not-stated' | 'unknown'
  unresolved_findings    TEXT    NOT NULL,                -- non-negative integer as text | 'unknown'
  remediation_status     TEXT    NOT NULL CHECK (remediation_status IN ('all_resolved_per_report','partially_resolved_per_report','unresolved_per_report','unknown')),
  correspondence         TEXT    NOT NULL CHECK (correspondence IN ('matches','changed-since','not-stated','not-assessed')),
  basis_chain_id         TEXT,
  basis_address          TEXT,
  basis_commit           TEXT,                            -- deployed commit, 7-40 hex
  basis_code_hash        TEXT,                            -- deployed runtime code hash, 64 hex
  basis_changed_at       TEXT,                            -- when the implementation changed, if that is the basis
  basis_as_of            TEXT,
  basis_source_ref       TEXT,
  verified_at            TEXT    NOT NULL,                -- ISO-8601 | 'unknown'
  valid_from             INTEGER NOT NULL,
  valid_to               INTEGER,
  closed_at              INTEGER,
  closed_by              TEXT,                            -- source_ref of the evidence that closed the row
  source_ref             TEXT    NOT NULL,
  observed_at            INTEGER NOT NULL,
  recorded_at            INTEGER NOT NULL,
  recorded_by            TEXT    NOT NULL,
  evidence_locator       TEXT    NOT NULL,
  evidence_hash          TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (correspondence NOT IN ('matches','changed-since') OR (basis_chain_id IS NOT NULL AND basis_address IS NOT NULL
         AND (basis_commit IS NOT NULL OR basis_code_hash IS NOT NULL) AND basis_as_of IS NOT NULL AND basis_source_ref IS NOT NULL)),
  CHECK (correspondence <> 'not-stated' OR audited_commit = 'not-stated'),
  CHECK (recorded_at >= observed_at),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL) AND (valid_to IS NULL) = (closed_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_protocol_audit_records_open
  ON protocol_audit_records (protocol_id, report_ref) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS idx_protocol_audit_records_history
  ON protocol_audit_records (protocol_id, recorded_at);
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_one_open BEFORE INSERT ON protocol_audit_records
WHEN EXISTS (SELECT 1 FROM protocol_audit_records WHERE id = NEW.id)
  OR (NEW.valid_to IS NULL AND EXISTS (SELECT 1 FROM protocol_audit_records
    WHERE protocol_id = NEW.protocol_id AND report_ref = NEW.report_ref AND valid_to IS NULL))
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: close the open row before opening another'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_no_overlap BEFORE INSERT ON protocol_audit_records
WHEN EXISTS (SELECT 1 FROM protocol_audit_records
    WHERE protocol_id = NEW.protocol_id AND report_ref = NEW.report_ref AND valid_to > NEW.valid_from)
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: overlaps a closed row'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_no_overlap_open BEFORE INSERT ON protocol_audit_records
WHEN EXISTS (SELECT 1 FROM protocol_audit_records
    WHERE protocol_id = NEW.protocol_id AND report_ref = NEW.report_ref AND valid_to IS NULL AND valid_from < NEW.valid_to)
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: overlaps the open row'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_no_delete BEFORE DELETE ON protocol_audit_records
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: rows are closed, never deleted'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_immutable BEFORE UPDATE ON protocol_audit_records
WHEN OLD.valid_to IS NOT NULL
  OR NEW.id IS NOT OLD.id
  OR NEW.protocol_id IS NOT OLD.protocol_id
  OR NEW.auditor IS NOT OLD.auditor
  OR NEW.report_ref IS NOT OLD.report_ref
  OR NEW.report_sha256 IS NOT OLD.report_sha256
  OR NEW.report_date IS NOT OLD.report_date
  OR NEW.scope_as_stated IS NOT OLD.scope_as_stated
  OR NEW.not_reviewed_as_stated IS NOT OLD.not_reviewed_as_stated
  OR NEW.audited_commit IS NOT OLD.audited_commit
  OR NEW.unresolved_findings IS NOT OLD.unresolved_findings
  OR NEW.remediation_status IS NOT OLD.remediation_status
  OR NEW.correspondence IS NOT OLD.correspondence
  OR NEW.basis_chain_id IS NOT OLD.basis_chain_id
  OR NEW.basis_address IS NOT OLD.basis_address
  OR NEW.basis_commit IS NOT OLD.basis_commit
  OR NEW.basis_code_hash IS NOT OLD.basis_code_hash
  OR NEW.basis_changed_at IS NOT OLD.basis_changed_at
  OR NEW.basis_as_of IS NOT OLD.basis_as_of
  OR NEW.basis_source_ref IS NOT OLD.basis_source_ref
  OR NEW.verified_at IS NOT OLD.verified_at
  OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.source_ref IS NOT OLD.source_ref
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.evidence_locator IS NOT OLD.evidence_locator
  OR NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: a closed row, and every column except the closing ones, is immutable'); END;
