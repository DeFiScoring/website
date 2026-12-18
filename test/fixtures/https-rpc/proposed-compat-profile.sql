-- PROPOSED (#212, scope item 7): registry seed for the ETH_RPC_URL compatibility
-- profile. Not a migration: session 03 assigns the slot. Exercised by
-- test/https-rpc-adapter.mjs on top of the real migrations (node:sqlite D1 shim).
--
-- The environment overrides become registry endpoints that point at their
-- binding by name (locator_ref = 'bind:<NAME>'). No URL or credential is stored.
-- An endpoint whose binding is unset resolves to locator_missing in egress
-- (#210) and contributes no host to the allowlist.
--
-- Order mirrors lib/providers.js: managed providers 10/20/30 (migration 0017),
-- then the per-chain RPC_URL_<chainId> (40), then the legacy ETH_RPC_URL,
-- ARB_RPC_URL, POLY_RPC_URL (41). Two providers keep (provider_id, chain_id)
-- unique.
--
-- Rows start 'registered' with no traffic: configuration alone never earns
-- traffic (#214). Each one is enrolled like any endpoint (verify, shadow,
-- canary). Until then a caller moved onto the profile gets !ok and keeps its
-- existing fallback.
INSERT OR IGNORE INTO providers (id, name, kind, owner_class, credential_ref, status, created_at, updated_at) VALUES
  ('env-rpc',        'Per-chain RPC override (RPC_URL_<chainId>)',         'https_rpc', 'third_party',      NULL, 'active', 0, 0),
  ('env-rpc-legacy', 'Legacy RPC override (ETH_/ARB_/POLY_RPC_URL)',        'https_rpc', 'third_party',      NULL, 'active', 0, 0);

INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, created_at, updated_at)
  SELECT 'env-rpc:' || id, 'env-rpc', id, 'bind:RPC_URL_' || substr(expected_network_id, 8), 40, 0, 0
    FROM chains WHERE family = 'evm' AND expected_network_id GLOB 'eip155:[0-9]*';

INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, created_at, updated_at) VALUES
  ('env-rpc-legacy:ethereum', 'env-rpc-legacy', 'ethereum', 'bind:ETH_RPC_URL',  41, 0, 0),
  ('env-rpc-legacy:arbitrum', 'env-rpc-legacy', 'arbitrum', 'bind:ARB_RPC_URL',  41, 0, 0),
  ('env-rpc-legacy:polygon',  'env-rpc-legacy', 'polygon',  'bind:POLY_RPC_URL', 41, 0, 0);
