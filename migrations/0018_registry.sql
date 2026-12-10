-- 0018_registry.sql — asset registry core (issue #150; contract:
-- docs/data-contracts/registry.md; identifiers: docs/data-contracts/identifiers.md).
--
-- Additive only: creates registry_* tables, indexes and guard triggers; alters
-- no existing table. Slot requested in #200 (0015 #256, 0016 #142, 0017 #204).
--
-- Conventions: times are unix ms UTC; canonical IDs come from worker/lib/ids.js;
-- addresses are stored normalized (inside the natural key); ratios and base-unit
-- quantities are TEXT decimal strings, never REAL; rows are closed (valid_to +
-- closed_at set once), never deleted; provenance columns on every table.

CREATE TABLE IF NOT EXISTS registry_entities (
  id               TEXT    PRIMARY KEY CHECK (id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' AND length(id) = 30),
  kind             TEXT    NOT NULL CHECK (kind IN ('issuer','custodian','bridge_operator','marketplace','protocol_operator','other')),
  status           TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','merged','retired')),
  successor_id     TEXT    REFERENCES registry_entities(id),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_entities_no_delete BEFORE DELETE ON registry_entities
BEGIN SELECT RAISE(ABORT, 'registry_entities: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_entities_immutable BEFORE UPDATE ON registry_entities
WHEN (OLD.valid_to IS NOT NULL AND (NEW.valid_to IS NOT OLD.valid_to OR NEW.closed_at IS NOT OLD.closed_at)) OR
       NEW.id IS NOT OLD.id OR
       NEW.kind IS NOT OLD.kind OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_entities: closed rows and identity/provenance columns are immutable'); END;

CREATE TABLE IF NOT EXISTS registry_assets (
  id               TEXT    PRIMARY KEY CHECK ((id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR id GLOB 'col_[0-9a-hjkmnp-tv-z]*') AND length(id) = 30),
  asset_kind       TEXT    NOT NULL CHECK (asset_kind IN ('fungible','nft_collection')),
  status           TEXT    NOT NULL DEFAULT 'candidate'
                   CHECK (status IN ('candidate','active','delisted','migrated','redenominated','merged','retired')),
  successor_id     TEXT    REFERENCES registry_assets(id),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK ((asset_kind = 'fungible') = (id GLOB 'ast_*'))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_assets_no_delete BEFORE DELETE ON registry_assets
BEGIN SELECT RAISE(ABORT, 'registry_assets: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_assets_immutable BEFORE UPDATE ON registry_assets
WHEN (OLD.valid_to IS NOT NULL AND (NEW.valid_to IS NOT OLD.valid_to OR NEW.closed_at IS NOT OLD.closed_at)) OR
       NEW.id IS NOT OLD.id OR
       NEW.asset_kind IS NOT OLD.asset_kind OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_assets: closed rows and identity/provenance columns are immutable'); END;

CREATE TABLE IF NOT EXISTS registry_deployments (
  id               TEXT    PRIMARY KEY CHECK (id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' AND length(id) = 30),
  asset_id         TEXT    NOT NULL REFERENCES registry_assets(id),
  natural_key      TEXT    NOT NULL UNIQUE,      -- normalizeDeployment() output; one deployment, one key, forever
  chain_namespace  TEXT    NOT NULL,             -- CAIP-2 namespace (eip155, bip122, solana)
  chain_reference  TEXT    NOT NULL,             -- CAIP-2 reference
  asset_namespace  TEXT    NOT NULL,             -- erc20 | erc721 | erc1155 | token | slip44 (native)
  asset_reference  TEXT    NOT NULL,             -- normalized contract / mint / SLIP-44 coin type
  token_standard   TEXT    NOT NULL CHECK (token_standard IN ('native','erc20','erc721','erc1155','spl')),
  decimals         INTEGER CHECK (decimals IS NULL OR (decimals BETWEEN 0 AND 255)),
  first_seen_ref   TEXT,                         -- finalized block/slot reference at source
  provisional      INTEGER NOT NULL DEFAULT 0 CHECK (provisional IN (0,1)),
  status           TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('provisional','active','deprecated','withdrawn')),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK (natural_key = chain_namespace || ':' || chain_reference || '/' || asset_namespace || ':' || asset_reference),
  CHECK ((token_standard = 'native') = (asset_namespace = 'slip44')),
  CHECK (provisional = 0 OR status IN ('provisional','withdrawn'))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_deployments_no_delete BEFORE DELETE ON registry_deployments
BEGIN SELECT RAISE(ABORT, 'registry_deployments: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_deployments_immutable BEFORE UPDATE ON registry_deployments
WHEN (OLD.valid_to IS NOT NULL AND (NEW.valid_to IS NOT OLD.valid_to OR NEW.closed_at IS NOT OLD.closed_at)) OR
       NEW.id IS NOT OLD.id OR
       NEW.asset_id IS NOT OLD.asset_id OR
       NEW.natural_key IS NOT OLD.natural_key OR
       NEW.chain_namespace IS NOT OLD.chain_namespace OR
       NEW.chain_reference IS NOT OLD.chain_reference OR
       NEW.asset_namespace IS NOT OLD.asset_namespace OR
       NEW.asset_reference IS NOT OLD.asset_reference OR
       NEW.token_standard IS NOT OLD.token_standard OR
       NEW.decimals IS NOT OLD.decimals OR
       NEW.first_seen_ref IS NOT OLD.first_seen_ref OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_deployments: closed rows and identity/provenance columns are immutable'); END;

CREATE INDEX IF NOT EXISTS idx_registry_deployments_chain_ref
  ON registry_deployments (chain_namespace, chain_reference, asset_reference);
CREATE INDEX IF NOT EXISTS idx_registry_deployments_asset
  ON registry_deployments (asset_id, valid_from);

CREATE TABLE IF NOT EXISTS registry_relationships (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  kind             TEXT    NOT NULL CHECK (kind IN ('issued_by','underlying_of','wraps','bridged_from','receipt_of',
                                                    'migrated_to','redenominated_to','merged_into','split_into','custodied_by')),
  from_id          TEXT    NOT NULL CHECK (from_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR from_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR from_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR from_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR from_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  to_id            TEXT    NOT NULL CHECK (to_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR to_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  ratio            TEXT    CHECK (ratio IS NULL OR (ratio <> '' AND ratio NOT GLOB '*[^0-9.]*' AND ratio NOT GLOB '.*' AND ratio NOT GLOB '*.' AND length(ratio) - length(replace(ratio, '.', '')) <= 1 AND (ratio NOT GLOB '0[0-9]*'))),   -- exact decimal string: to-units per from-unit
  state            TEXT    NOT NULL DEFAULT 'current' CHECK (state IN ('current','closed','disputed')),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK (from_id <> to_id),
  CHECK ((state = 'closed') = (valid_to IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_relationships_no_delete BEFORE DELETE ON registry_relationships
BEGIN SELECT RAISE(ABORT, 'registry_relationships: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_relationships_immutable BEFORE UPDATE ON registry_relationships
WHEN OLD.valid_to IS NOT NULL OR
       NEW.id IS NOT OLD.id OR
       NEW.kind IS NOT OLD.kind OR
       NEW.from_id IS NOT OLD.from_id OR
       NEW.to_id IS NOT OLD.to_id OR
       NEW.ratio IS NOT OLD.ratio OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_relationships: closed rows and identity/provenance columns are immutable'); END;

CREATE UNIQUE INDEX IF NOT EXISTS uq_registry_relationships_current
  ON registry_relationships (kind, from_id, to_id) WHERE state = 'current';
CREATE INDEX IF NOT EXISTS idx_registry_relationships_from ON registry_relationships (from_id, valid_from);
CREATE INDEX IF NOT EXISTS idx_registry_relationships_to   ON registry_relationships (to_id, valid_from);

CREATE TABLE IF NOT EXISTS registry_names (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id       TEXT    NOT NULL CHECK (subject_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  name_kind        TEXT    NOT NULL CHECK (name_kind IN ('ticker','display_name','legal_name')),
  value            TEXT    NOT NULL CHECK (length(value) BETWEEN 1 AND 200),
  state            TEXT    NOT NULL DEFAULT 'current' CHECK (state IN ('current','closed','disputed')),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK ((state = 'closed') = (valid_to IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_names_no_delete BEFORE DELETE ON registry_names
BEGIN SELECT RAISE(ABORT, 'registry_names: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_names_immutable BEFORE UPDATE ON registry_names
WHEN OLD.valid_to IS NOT NULL OR
       NEW.id IS NOT OLD.id OR
       NEW.subject_id IS NOT OLD.subject_id OR
       NEW.name_kind IS NOT OLD.name_kind OR
       NEW.value IS NOT OLD.value OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_names: closed rows and identity/provenance columns are immutable'); END;

-- Tickers are attributes, never keys: no uniqueness on value. Lookup by value
-- returns every candidate (ambiguous when several; #152).
CREATE INDEX IF NOT EXISTS idx_registry_names_subject ON registry_names (subject_id, name_kind, valid_from);
CREATE INDEX IF NOT EXISTS idx_registry_names_value   ON registry_names (name_kind, value COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS registry_labels (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id       TEXT    NOT NULL CHECK (subject_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  label            TEXT    NOT NULL CHECK (label <> '' AND label NOT GLOB '*[^a-z0-9_]*'),  -- vocabulary: #151
  sub_label        TEXT    CHECK (sub_label IS NULL OR (sub_label <> '' AND sub_label NOT GLOB '*[^a-z0-9_]*')),
  is_primary       INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  state            TEXT    NOT NULL DEFAULT 'asserted' CHECK (state IN ('asserted','corroborated','disputed','expired')),
  confidence       TEXT    NOT NULL CHECK (confidence IN ('high','medium','low')),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK ((state = 'expired') = (valid_to IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_labels_no_delete BEFORE DELETE ON registry_labels
BEGIN SELECT RAISE(ABORT, 'registry_labels: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_labels_immutable BEFORE UPDATE ON registry_labels
WHEN OLD.valid_to IS NOT NULL OR
       NEW.id IS NOT OLD.id OR
       NEW.subject_id IS NOT OLD.subject_id OR
       NEW.label IS NOT OLD.label OR
       NEW.sub_label IS NOT OLD.sub_label OR
       NEW.is_primary IS NOT OLD.is_primary OR
       NEW.confidence IS NOT OLD.confidence OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_labels: closed rows and identity/provenance columns are immutable'); END;

CREATE UNIQUE INDEX IF NOT EXISTS uq_registry_labels_primary
  ON registry_labels (subject_id) WHERE is_primary = 1 AND valid_to IS NULL;
CREATE INDEX IF NOT EXISTS idx_registry_labels_label ON registry_labels (label, valid_from);

CREATE TABLE IF NOT EXISTS registry_control_facets (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id       TEXT    NOT NULL CHECK (subject_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  facet            TEXT    NOT NULL CHECK (facet IN ('issuer_control','freeze','upgrade','custody')),
  value_state      TEXT    NOT NULL CHECK (value_state IN ('value','none','unknown')),   -- none != unknown (#151)
  value            TEXT,
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK ((value_state = 'value') = (value IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_control_facets_no_delete BEFORE DELETE ON registry_control_facets
BEGIN SELECT RAISE(ABORT, 'registry_control_facets: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_control_facets_immutable BEFORE UPDATE ON registry_control_facets
WHEN OLD.valid_to IS NOT NULL OR
       NEW.id IS NOT OLD.id OR
       NEW.subject_id IS NOT OLD.subject_id OR
       NEW.facet IS NOT OLD.facet OR
       NEW.value_state IS NOT OLD.value_state OR
       NEW.value IS NOT OLD.value OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_control_facets: closed rows and identity/provenance columns are immutable'); END;

CREATE UNIQUE INDEX IF NOT EXISTS uq_registry_control_facets_open
  ON registry_control_facets (subject_id, facet) WHERE valid_to IS NULL;

CREATE TABLE IF NOT EXISTS registry_identifier_mappings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  provider         TEXT    NOT NULL CHECK (provider <> '' AND provider NOT GLOB '*[^a-z0-9_-]*'),
  provider_id_kind TEXT    NOT NULL CHECK (provider_id_kind IN ('asset','chain','protocol','collection','deployment')),
  provider_id      TEXT    NOT NULL CHECK (provider_id <> ''),
  subject_id       TEXT    NOT NULL CHECK (subject_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  method           TEXT    NOT NULL CHECK (method IN ('contract-exact','steward','provider-declared')),  -- never ticker/name (#154, #155)
  confidence       TEXT    NOT NULL CHECK (confidence IN ('high','medium','low')),
  state            TEXT    NOT NULL DEFAULT 'current' CHECK (state IN ('current','closed','disputed')),
  valid_from       INTEGER NOT NULL,            -- unix ms UTC, inclusive (valid time)
  valid_to         INTEGER,                     -- unix ms UTC, exclusive; NULL = open
  closed_at        INTEGER,                     -- unix ms UTC: recorded time valid_to was set
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((valid_to IS NULL) = (closed_at IS NULL)),
  CHECK ((state = 'closed') = (valid_to IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_identifier_mappings_no_delete BEFORE DELETE ON registry_identifier_mappings
BEGIN SELECT RAISE(ABORT, 'registry_identifier_mappings: rows are closed, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_registry_identifier_mappings_immutable BEFORE UPDATE ON registry_identifier_mappings
WHEN OLD.valid_to IS NOT NULL OR
       NEW.id IS NOT OLD.id OR
       NEW.provider IS NOT OLD.provider OR
       NEW.provider_id_kind IS NOT OLD.provider_id_kind OR
       NEW.provider_id IS NOT OLD.provider_id OR
       NEW.subject_id IS NOT OLD.subject_id OR
       NEW.method IS NOT OLD.method OR
       NEW.confidence IS NOT OLD.confidence OR
       NEW.valid_from IS NOT OLD.valid_from OR
       NEW.source_ref IS NOT OLD.source_ref OR
       NEW.observed_at IS NOT OLD.observed_at OR
       NEW.recorded_at IS NOT OLD.recorded_at OR
       NEW.recorded_by IS NOT OLD.recorded_by OR
       NEW.evidence_locator IS NOT OLD.evidence_locator OR
       NEW.evidence_hash IS NOT OLD.evidence_hash
BEGIN SELECT RAISE(ABORT, 'registry_identifier_mappings: closed rows and identity/provenance columns are immutable'); END;

CREATE UNIQUE INDEX IF NOT EXISTS uq_registry_identifier_mappings_current
  ON registry_identifier_mappings (provider, provider_id_kind, provider_id) WHERE state = 'current';
CREATE INDEX IF NOT EXISTS idx_registry_identifier_mappings_subject
  ON registry_identifier_mappings (subject_id, provider);

CREATE TABLE IF NOT EXISTS registry_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key        TEXT    NOT NULL UNIQUE,      -- idempotency key: replaying an event is a no-op
  op               TEXT    NOT NULL CHECK (op <> '' AND op NOT GLOB '*[^a-z0-9_-]*'),
  subject_id       TEXT    NOT NULL CHECK (subject_id GLOB 'ast_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'col_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'dep_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'ent_[0-9a-hjkmnp-tv-z]*' OR subject_id GLOB 'prt_[0-9a-hjkmnp-tv-z]*'),
  table_name       TEXT    NOT NULL CHECK (table_name GLOB 'registry_*'),
  row_ref          TEXT    NOT NULL,             -- primary key of the row written or closed
  reason           TEXT    NOT NULL CHECK (length(reason) > 0),
  before_json      TEXT,
  after_json       TEXT,
  -- provenance (every registry table; test/registry.mjs enforces this)
  source_ref       TEXT    NOT NULL,            -- source register entry (#161/#195) or steward
  observed_at      INTEGER NOT NULL,            -- unix ms UTC: when the source says it was true
  recorded_at      INTEGER NOT NULL,            -- unix ms UTC: when the registry wrote the row
  recorded_by      TEXT    NOT NULL,            -- job run id (#109) or 'steward:<id>'
  evidence_locator TEXT    NOT NULL,            -- where the evidence is (URL, R2 key, tx ref)
  evidence_hash    TEXT    CHECK (evidence_hash IS NULL OR (length(evidence_hash) = 64 AND evidence_hash NOT GLOB '*[^0-9a-f]*'))
);

CREATE TRIGGER IF NOT EXISTS trg_registry_events_no_delete BEFORE DELETE ON registry_events
BEGIN SELECT RAISE(ABORT, 'registry_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_registry_events_no_update BEFORE UPDATE ON registry_events
BEGIN SELECT RAISE(ABORT, 'registry_events is append-only'); END;

CREATE INDEX IF NOT EXISTS idx_registry_events_subject ON registry_events (subject_id, recorded_at);
