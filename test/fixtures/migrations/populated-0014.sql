-- Populated previous-schema fixture, stage 2: rows for the tables 0012–0014
-- add, seeded on top of stage 1 once main's migrations are all applied.
-- Synthetic data only. Used by test/migrations-order.mjs (#82, #200).

INSERT INTO watched_wallets (id, user_id, wallet, label, created_at) VALUES
  ('wwl_1', 'usr_pro',  '0x6666666666666666666666666666666666666666', 'Treasury', 1767225600000),
  ('wwl_2', 'usr_pro',  '0x7777777777777777777777777777777777777777', NULL,       1767225600000),
  ('wwl_3', 'usr_free', '0x6666666666666666666666666666666666666666', NULL,       1767225600000);

INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, last_used_at, revoked_at) VALUES
  ('key_live', 'usr_pro', 'underwriting-prod', 'dfs_live_ab', 'aa00000000000000000000000000000000000000000000000000000000000001', 1767225600000, 1767300000000, NULL),
  ('key_rev',  'usr_pro', 'old',               'dfs_live_cd', 'aa00000000000000000000000000000000000000000000000000000000000002', 1767000000000, 1767100000000, 1767200000000);

INSERT INTO api_key_usage (key_id, day, requests) VALUES
  ('key_live', '2026-01-01', 120),
  ('key_live', '2026-01-02', 87),
  ('key_rev',  '2025-12-29', 5);

INSERT INTO stripe_events (event_id, state, claim_token, claimed_at, completed_at) VALUES
  ('evt_test_done', 'done',       'clm_1', 1767225600000, 1767225601000),
  ('evt_test_inflight', 'processing', 'clm_2', 1767312000000, NULL);
