-- 0017_provider_registry.sql — chain and provider registry with capabilities (#204)
-- ---------------------------------------------------------------------------
-- Data contract: docs/data-contracts/provider-registry.md. Owner: #204.
-- Slot requested on #200 (0016 is left to #142).
--
-- Additive and inert: nothing routes from these tables until the adapter
-- (#205) reads them. worker/lib/chains.js stays the source of display fields;
-- test/provider-registry.mjs pins the seeded chains to it.
--
-- No column can hold a credential value or an endpoint URL: credentials and
-- locations are *references* (cred:NAME / bind:NAME) resolved at runtime from
-- Worker bindings or secrets (#210). CHECK constraints reject anything else,
-- including a URL with a key in its path.
-- ---------------------------------------------------------------------------

-- A chain/network the platform may read. `expected_network_id` is a CAIP-2
-- string (eip155:1, bip122:<genesis-prefix>, …) so a non-EVM chain needs no
-- schema change. `expected_genesis_hash` is NULL until an operator records it;
-- no endpoint on a chain without one can become routable (trigger below).
CREATE TABLE IF NOT EXISTS chains (
  id                    TEXT PRIMARY KEY,                       -- stable slug, = chains.js id for EVM
  family                TEXT NOT NULL CHECK (length(family) BETWEEN 1 AND 32),  -- evm, utxo, …
  expected_network_id   TEXT NOT NULL UNIQUE CHECK (expected_network_id GLOB '?*:?*'),
  expected_genesis_hash TEXT,
  native_unit           TEXT NOT NULL,
  finality_policy_ref   TEXT,                                   -- #208
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
  version               INTEGER NOT NULL DEFAULT 1,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

-- A source of chain data. `licence_id` references the source/licence register
-- (#195); this table does not duplicate it.
CREATE TABLE IF NOT EXISTS providers (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('managed','https_rpc','connector','simulator')),
  owner_class    TEXT NOT NULL CHECK (owner_class IN ('third_party','designated_owner')),
  licence_id     TEXT,
  credential_ref TEXT CHECK (credential_ref IS NULL OR (
                   credential_ref GLOB 'cred:?*' AND credential_ref NOT GLOB '*[^A-Za-z0-9_.:-]*')),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- Provider × chain. Budgets, cost and freshness are nullable on purpose: they
-- are set after baseline measurement, never guessed.
CREATE TABLE IF NOT EXISTS provider_endpoints (
  id                     TEXT PRIMARY KEY,
  provider_id            TEXT NOT NULL REFERENCES providers(id),
  chain_id               TEXT NOT NULL REFERENCES chains(id),
  locator_ref            TEXT CHECK (locator_ref IS NULL OR (
                           locator_ref GLOB 'bind:?*' AND locator_ref NOT GLOB '*[^A-Za-z0-9_.:-]*')),
  rate_requests          INTEGER CHECK (rate_requests IS NULL OR rate_requests > 0),
  rate_interval_s        INTEGER CHECK (rate_interval_s IS NULL OR rate_interval_s > 0),
  rate_burst             INTEGER CHECK (rate_burst IS NULL OR rate_burst > 0),
  rate_concurrency       INTEGER CHECK (rate_concurrency IS NULL OR rate_concurrency > 0),
  client_version         TEXT,
  region                 TEXT,
  cost_class             TEXT CHECK (cost_class IS NULL OR cost_class IN ('free','metered','flat','owner_operated')),
  unit_cost_micros       INTEGER CHECK (unit_cost_micros IS NULL OR unit_cost_micros >= 0),
  priority               INTEGER NOT NULL DEFAULT 100,           -- lower is preferred
  max_head_lag_blocks    INTEGER CHECK (max_head_lag_blocks IS NULL OR max_head_lag_blocks >= 0),
  enrollment_state       TEXT NOT NULL DEFAULT 'registered' CHECK (enrollment_state IN
                           ('registered','verifying','shadow','canary','serving','quarantined','retired')),
  traffic_bps            INTEGER NOT NULL DEFAULT 0 CHECK (traffic_bps BETWEEN 0 AND 10000),
  observed_network_id    TEXT,
  observed_genesis_hash  TEXT,
  last_verified_at       INTEGER,
  last_verification      TEXT CHECK (last_verification IS NULL OR last_verification IN ('pass','fail')),
  version                INTEGER NOT NULL DEFAULT 1,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  UNIQUE (provider_id, chain_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_endpoints_chain ON provider_endpoints (chain_id, enrollment_state);

-- One row per (endpoint, capability). Absent row = not declared.
--   latest_block · finalized_block · archive (earliest_block) · logs
--   (max_log_range) · state_at_block · index_token_discovery ·
--   index_transfer_history · index_first_tx
CREATE TABLE IF NOT EXISTS provider_endpoint_capabilities (
  endpoint_id    TEXT NOT NULL REFERENCES provider_endpoints(id) ON DELETE CASCADE,
  capability     TEXT NOT NULL CHECK (capability IN (
                   'latest_block','finalized_block','archive','logs','state_at_block',
                   'index_token_discovery','index_transfer_history','index_first_tx')),
  state          TEXT NOT NULL CHECK (state IN ('declared','verified','failed_verification','not_offered')),
  earliest_block INTEGER CHECK (earliest_block IS NULL OR earliest_block >= 0),
  max_log_range  INTEGER CHECK (max_log_range IS NULL OR max_log_range > 0),
  verified_at    INTEGER,
  PRIMARY KEY (endpoint_id, capability)
);

-- Append-only history for chains, providers and endpoints. Exactly one open
-- row (valid_to IS NULL) per entity; a past read is attributed to the row
-- whose [valid_from, valid_to) contains its timestamp.
CREATE TABLE IF NOT EXISTS provider_registry_versions (
  entity_type   TEXT NOT NULL CHECK (entity_type IN ('chain','provider','endpoint')),
  entity_id     TEXT NOT NULL,
  version       INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  actor_id      TEXT NOT NULL,
  actor_label   TEXT,
  reason        TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  valid_from    INTEGER NOT NULL,
  valid_to      INTEGER,
  PRIMARY KEY (entity_type, entity_id, version)
);
CREATE INDEX IF NOT EXISTS idx_provider_registry_versions_open
  ON provider_registry_versions (entity_type, entity_id, valid_to);

-- Defence in depth for the rule the library enforces first: an endpoint whose
-- observed network or genesis does not equal the chain's expectation (or whose
-- chain has none recorded) can never enter a traffic-bearing state.
CREATE TRIGGER IF NOT EXISTS trg_provider_endpoints_identity_gate_upd
BEFORE UPDATE OF enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash ON provider_endpoints
WHEN NEW.enrollment_state IN ('canary','serving') OR NEW.traffic_bps > 0
BEGIN
  SELECT RAISE(ABORT, 'endpoint_identity_unverified')
  WHERE NOT EXISTS (
    SELECT 1 FROM chains c
     WHERE c.id = NEW.chain_id
       AND c.expected_genesis_hash IS NOT NULL
       AND lower(NEW.observed_genesis_hash) = lower(c.expected_genesis_hash)
       AND NEW.observed_network_id = c.expected_network_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_provider_endpoints_identity_gate_ins
BEFORE INSERT ON provider_endpoints
WHEN NEW.enrollment_state IN ('canary','serving') OR NEW.traffic_bps > 0
BEGIN
  SELECT RAISE(ABORT, 'endpoint_identity_unverified')
  WHERE NOT EXISTS (
    SELECT 1 FROM chains c
     WHERE c.id = NEW.chain_id
       AND c.expected_genesis_hash IS NOT NULL
       AND lower(NEW.observed_genesis_hash) = lower(c.expected_genesis_hash)
       AND NEW.observed_network_id = c.expected_network_id);
END;

-- ---------------------------------------------------------------------------
-- Seed: the 11 EVM chains in worker/lib/chains.js and the three managed
-- providers in worker/lib/providers.js. Capabilities are those the current
-- code uses, marked `declared` (not verified) until #205 probes them. Genesis
-- hashes are left NULL: recording them is an operator step, so nothing seeded
-- here can become routable by itself.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO chains (id, family, expected_network_id, native_unit, status, created_at, updated_at) VALUES
  ('ethereum',  'evm', 'eip155:1',      'ETH',  'active', 0, 0),
  ('optimism',  'evm', 'eip155:10',     'ETH',  'active', 0, 0),
  ('arbitrum',  'evm', 'eip155:42161',  'ETH',  'active', 0, 0),
  ('base',      'evm', 'eip155:8453',   'ETH',  'active', 0, 0),
  ('polygon',   'evm', 'eip155:137',    'POL',  'active', 0, 0),
  ('bnb',       'evm', 'eip155:56',     'BNB',  'active', 0, 0),
  ('avalanche', 'evm', 'eip155:43114',  'AVAX', 'active', 0, 0),
  ('gnosis',    'evm', 'eip155:100',    'xDAI', 'active', 0, 0),
  ('linea',     'evm', 'eip155:59144',  'ETH',  'active', 0, 0),
  ('scroll',    'evm', 'eip155:534352', 'ETH',  'active', 0, 0),
  ('zksync',    'evm', 'eip155:324',    'ETH',  'active', 0, 0);

INSERT OR IGNORE INTO providers (id, name, kind, owner_class, credential_ref, status, created_at, updated_at) VALUES
  ('alchemy',   'Alchemy',      'managed', 'third_party', 'cred:ALCHEMY_KEY',       'active', 0, 0),
  ('moralis',   'Moralis',      'managed', 'third_party', 'cred:MORALIS_KEY',       'active', 0, 0),
  ('etherscan', 'Etherscan v2', 'managed', 'third_party', 'cred:ETHERSCAN_API_KEY', 'active', 0, 0);

-- Priorities mirror today's resolver order (Alchemy → Moralis → Etherscan).
-- Alchemy has no Gnosis network (chains.js gnosis.alchemy = null).
INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, priority, created_at, updated_at)
  SELECT 'alchemy:' || id, 'alchemy', id, 10, 0, 0 FROM chains WHERE family = 'evm' AND id <> 'gnosis';
INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, priority, created_at, updated_at)
  SELECT 'moralis:' || id, 'moralis', id, 20, 0, 0 FROM chains WHERE family = 'evm';
INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, priority, created_at, updated_at)
  SELECT 'etherscan:' || id, 'etherscan', id, 30, 0, 0 FROM chains WHERE family = 'evm';

-- A VALUES list, not a UNION ALL chain: D1 caps a compound SELECT at 5 terms
-- ("too many terms in compound SELECT"), and a 7-term UNION ALL made this
-- migration fail on D1 (wrangler d1 migrations apply --local) while the
-- node:sqlite test shim accepted it. Same seven rows.
INSERT OR IGNORE INTO provider_endpoint_capabilities (endpoint_id, capability, state)
  SELECT e.id, c.column2, 'declared'
    FROM provider_endpoints e
    JOIN (VALUES ('alchemy',   'latest_block'),
                 ('alchemy',   'index_token_discovery'),
                 ('moralis',   'latest_block'),
                 ('moralis',   'index_token_discovery'),
                 ('etherscan', 'latest_block'),
                 ('etherscan', 'index_transfer_history'),
                 ('etherscan', 'index_first_tx')) c ON c.column1 = e.provider_id;

INSERT OR IGNORE INTO provider_registry_versions
  (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from)
  SELECT 'chain', id, 1, json_object('family', family, 'expected_network_id', expected_network_id,
           'native_unit', native_unit, 'status', status),
         'system:migration', 'migration 0017', 'seeded from worker/lib/chains.js', 0
    FROM chains;
INSERT OR IGNORE INTO provider_registry_versions
  (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from)
  SELECT 'provider', id, 1, json_object('name', name, 'kind', kind, 'owner_class', owner_class,
           'credential_ref', credential_ref, 'status', status),
         'system:migration', 'migration 0017', 'seeded from worker/lib/providers.js', 0
    FROM providers;
INSERT OR IGNORE INTO provider_registry_versions
  (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from)
  SELECT 'endpoint', id, 1, json_object('provider_id', provider_id, 'chain_id', chain_id,
           'priority', priority, 'enrollment_state', enrollment_state, 'traffic_bps', traffic_bps),
         'system:migration', 'migration 0017', 'seeded from worker/lib/providers.js resolver order', 0
    FROM provider_endpoints;
