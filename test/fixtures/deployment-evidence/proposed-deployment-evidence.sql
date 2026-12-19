-- PROPOSED schema for #506 (deployment-level control and audit evidence).
-- Not a migration: no slot has been allocated. The #200 integrator assigns
-- the slot; until then test/deployment-evidence.mjs applies this file on top
-- of every landed migration in the node:sqlite D1 shim.
-- Contract: docs/data-contracts/deployment-evidence.md v1.1.0.
-- Additive only. Does not alter registry_control_facets or registry_deployments.
-- Rows are closed, never deleted; identity and provenance columns are immutable.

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
  tombstoned_at             INTEGER,
  valid_from                INTEGER NOT NULL,
  valid_to                  INTEGER,
  closed_at                 INTEGER,
  source_ref                TEXT    NOT NULL,
  observed_at               INTEGER NOT NULL,
  recorded_at               INTEGER NOT NULL,
  recorded_by               TEXT    NOT NULL,
  evidence_locator          TEXT    NOT NULL,
  evidence_hash             TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK ((proxy_pattern = 'not_a_proxy') = (implementation_address = 'not_applicable')),
  CHECK (source_verification_state = 'unknown' OR source_verification_named_source IS NOT NULL),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_protocol_deployments_open
  ON protocol_deployments (protocol_id, chain_id, address) WHERE valid_to IS NULL;

CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_no_delete BEFORE DELETE ON protocol_deployments
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: rows are closed, never deleted'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_deployments_immutable BEFORE UPDATE ON protocol_deployments
WHEN OLD.valid_to IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.protocol_id IS NOT OLD.protocol_id OR NEW.chain_id IS NOT OLD.chain_id
  OR NEW.address IS NOT OLD.address OR NEW.proxy_pattern IS NOT OLD.proxy_pattern OR NEW.implementation_address IS NOT OLD.implementation_address
  OR NEW.implementation_commit IS NOT OLD.implementation_commit OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.source_ref IS NOT OLD.source_ref OR NEW.observed_at IS NOT OLD.observed_at OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NEW.recorded_by IS NOT OLD.recorded_by OR NEW.evidence_locator IS NOT OLD.evidence_locator OR NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'protocol_deployments: closed rows and identity/provenance columns are immutable'); END;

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
  basis_implementation   TEXT,                            -- deployed commit or code hash
  basis_as_of            TEXT,
  basis_source_ref       TEXT,
  verified_at            TEXT    NOT NULL,                -- ISO-8601 | 'unknown'
  valid_from             INTEGER NOT NULL,
  valid_to               INTEGER,
  closed_at              INTEGER,
  source_ref             TEXT    NOT NULL,
  observed_at            INTEGER NOT NULL,
  recorded_at            INTEGER NOT NULL,
  recorded_by            TEXT    NOT NULL,
  evidence_locator       TEXT    NOT NULL,
  evidence_hash          TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (correspondence NOT IN ('matches','changed-since') OR (basis_chain_id IS NOT NULL AND basis_address IS NOT NULL
         AND basis_implementation IS NOT NULL AND basis_as_of IS NOT NULL AND basis_source_ref IS NOT NULL)),
  CHECK (correspondence <> 'not-stated' OR audited_commit = 'not-stated'),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL))
);
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_no_delete BEFORE DELETE ON protocol_audit_records
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: rows are closed, never deleted'); END;
CREATE TRIGGER IF NOT EXISTS trg_protocol_audit_records_immutable BEFORE UPDATE ON protocol_audit_records
WHEN OLD.valid_to IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.protocol_id IS NOT OLD.protocol_id OR NEW.report_ref IS NOT OLD.report_ref
  OR NEW.audited_commit IS NOT OLD.audited_commit OR NEW.correspondence IS NOT OLD.correspondence OR NEW.valid_from IS NOT OLD.valid_from
  OR NEW.source_ref IS NOT OLD.source_ref OR NEW.observed_at IS NOT OLD.observed_at OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NEW.recorded_by IS NOT OLD.recorded_by OR NEW.evidence_locator IS NOT OLD.evidence_locator OR NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'protocol_audit_records: closed rows and identity/provenance columns are immutable'); END;
