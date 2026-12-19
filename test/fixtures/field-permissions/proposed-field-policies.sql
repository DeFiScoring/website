-- Proposed (#744): dated field policy records that narrow a source register
-- licence (#195) to a field or derived value. NOT a migration; a slot is
-- requested on #200. The register itself stays
-- docs/data-contracts/source-licences.json: this table holds no
-- redistribution class, licence state or upstream lineage.
--
-- A change is a new version row. Rows are append-only, so the version a
-- report was generated under can always be read back.
CREATE TABLE IF NOT EXISTS field_policies (
  policy_id         TEXT NOT NULL,
  version           INTEGER NOT NULL CHECK (version >= 1),
  kind              TEXT NOT NULL CHECK (kind IN ('raw','derived')),
  licence_ids_json  TEXT NOT NULL CHECK (json_valid(licence_ids_json) AND json_array_length(licence_ids_json) >= 1),
  subject           TEXT NOT NULL CHECK (subject GLOB 'field:*' OR subject GLOB 'derived:*'),
  source_revision   TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('in_force','pending_owner_review','revoked')),
  decision_ref      TEXT CHECK (decision_ref IS NULL OR decision_ref GLOB 'dec_[a-z0-9]*'),  -- opaque; the record is private
  effective         TEXT NOT NULL,   -- YYYY-MM-DD
  expires           TEXT,            -- YYYY-MM-DD
  synthetic         INTEGER NOT NULL CHECK (synthetic IN (0,1)),
  attribution_text  TEXT,
  attribution_mandatory INTEGER NOT NULL DEFAULT 0 CHECK (attribution_mandatory IN (0,1)),
  transformations_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(transformations_json)),
  derivatives_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(derivatives_json)),
  onward_distribution INTEGER NOT NULL CHECK (onward_distribution IN (0,1)),
  processor         TEXT NOT NULL,
  retention_days    INTEGER NOT NULL CHECK (retention_days >= 0),
  termination       TEXT NOT NULL CHECK (termination IN ('retain_full','retain_derivative','retain_evidence','discard')),
  reviewer          TEXT NOT NULL CHECK (reviewer GLOB 'role:*'),   -- a role, never a person
  recorded_at       INTEGER NOT NULL,
  PRIMARY KEY (policy_id, version),
  CHECK (status <> 'in_force' OR decision_ref IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_field_policies_subject ON field_policies (subject, source_revision, version);

CREATE TABLE IF NOT EXISTS field_policy_uses (
  policy_id        TEXT NOT NULL,
  version          INTEGER NOT NULL,
  channel          TEXT NOT NULL CHECK (channel IN ('internal_display','pdf_private','pdf_shared','csv','json','api','embed','mcp')),
  mode             TEXT NOT NULL CHECK (mode IN ('raw','derivative')),
  derivative       TEXT,
  audiences_json   TEXT NOT NULL CHECK (json_valid(audiences_json) AND json_array_length(audiences_json) >= 1 AND audiences_json NOT LIKE '%"*"%'),
  purposes_json    TEXT NOT NULL CHECK (json_valid(purposes_json) AND json_array_length(purposes_json) >= 1 AND purposes_json NOT LIKE '%"*"%'),
  territories_json TEXT NOT NULL CHECK (json_valid(territories_json) AND json_array_length(territories_json) >= 1 AND territories_json NOT LIKE '%"*"%'),
  FOREIGN KEY (policy_id, version) REFERENCES field_policies (policy_id, version),
  CHECK (mode <> 'derivative' OR derivative IS NOT NULL)
);

CREATE TRIGGER IF NOT EXISTS field_policies_no_update
  BEFORE UPDATE ON field_policies BEGIN SELECT RAISE(ABORT, 'append-only: add a new version'); END;
CREATE TRIGGER IF NOT EXISTS field_policies_no_delete
  BEFORE DELETE ON field_policies BEGIN SELECT RAISE(ABORT, 'append-only: add a new version'); END;
CREATE TRIGGER IF NOT EXISTS field_policy_uses_no_update
  BEFORE UPDATE ON field_policy_uses BEGIN SELECT RAISE(ABORT, 'append-only: add a new version'); END;
CREATE TRIGGER IF NOT EXISTS field_policy_uses_no_delete
  BEFORE DELETE ON field_policy_uses BEGIN SELECT RAISE(ABORT, 'append-only: add a new version'); END;
