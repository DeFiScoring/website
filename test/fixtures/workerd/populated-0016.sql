-- Synthetic data at the 0016 schema for test/workerd-runtime.mjs: the state
-- Timestamps are unix milliseconds (Date.now()), as the Worker writes them.
-- a production D1 could be in when migrations 0017+ are applied to it.
-- No real person, wallet, email or key. Edge rows are deliberate:
-- an email-only user with no wallet, a suspended user, a delivery whose
-- channel is gone (channel_id NULL), a revoked key, a lease still held,
-- a parked work item and a non-ASCII label. The score is from 2025, so that it
-- is past the retention window on every run date.
INSERT INTO users (id, primary_wallet, email, display_name, is_admin, created_at, last_login_at, suspended_at) VALUES
  (1, '0x1111111111111111111111111111111111111111', NULL, 'Fixture One', 0, 1767225600000, 1767312000000, NULL),
  (2, NULL, 'analyst@example.test', 'Email only', 0, 1767225600000, 1767312000000, NULL),
  (3, '0x3333333333333333333333333333333333333333', NULL, 'Suspendu — ünïcode', 1, 1767225600000, 1767312000000, 1767398400000);
INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', 'analyst@example.test', 2), ('wallet', '0x1111111111111111111111111111111111111111', 1);
INSERT INTO wallet_connections (user_id, wallet_address, label, signature, message_hash, is_primary, connected_at, last_seen_at, tags) VALUES
  (1, '0x1111111111111111111111111111111111111111', 'main', '0xsig', '0xhash', 1, 1767225600000, 1767312000000, 'fixture'),
  (3, '0x3333333333333333333333333333333333333333', NULL, '0xsig3', '0xhash3', 1, 1767225600000, 1767312000000, NULL);
INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at, user_agent_hash) VALUES
  ('sess-fixture-1', 1, '0x1111111111111111111111111111111111111111', 1767225600000, 1999999999000, 1767312000000, NULL);
INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (1, 'plus', 'active', 1767225600000, 1767225600000);
INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, created_at, secret) VALUES
  (1, 1, 'webhook', 'https://hooks.example.test/a', 'hook', 1, 1767225600000, 'fixture-secret');
INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, cooldown_secs, created_at, updated_at) VALUES
  (1, 1, '0x1111111111111111111111111111111111111111', 'score_change', '{"threshold":50}', '[1]', 1, 3600, 1767225600000, 1767225600000);
INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES
  (1, 1, 1, 1, 1767312000000, 'sent', '{}'),
  (2, 1, NULL, 1, 1767312100000, 'failed', '{"note":"channel deleted"}');
INSERT INTO watched_wallets (id, user_id, wallet, label, created_at) VALUES
  (1, 1, '0x1111111111111111111111111111111111111111', 'self', 1767225600000),
  (2, 1, '0x2222222222222222222222222222222222222222', 'watched', 1767225600000);
INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, revoked_at) VALUES
  ('key-live', 1, 'ci', 'dsk_live', 'hash-live', 1767225600000, NULL),
  ('key-revoked', 1, 'old', 'dsk_old', 'hash-old', 1767225600000, 1767312000000);
INSERT INTO api_key_usage (key_id, day, requests) VALUES ('key-live', '2026-01-01', 12);
INSERT INTO health_scores (wallet, score, computed_at) VALUES ('0x1111111111111111111111111111111111111111', 640, 1735689600000);
INSERT INTO watchlists (wallet, item, kind, label, added_at) VALUES ('0x1111111111111111111111111111111111111111', 'aave-v3', 'protocol', NULL, 1767225600000);
INSERT INTO stripe_events (event_id, state, claim_token, claimed_at, completed_at) VALUES ('evt_fixture', 'done', 'tok', 1767225600000, 1767225601000);
INSERT INTO job_runs (job, trigger, started_at, lease_expires_at, finished_at, outcome) VALUES
  ('rescore', 'cron', 1767225600000, 1767225900000, 1767225650000, 'ok'),
  ('alert-scan', 'cron', 1767225600000, 1999999999000, NULL, NULL);
INSERT INTO job_checkpoints (job, partition_key, cursor, as_of, version, updated_at) VALUES ('alert-scan', 'chain:1', '{"block":19000000}', 1767225600000, 3, 1767225600000);
INSERT INTO work_items (job, subject_type, subject_id, partition_key, state, due_at, attempts, parked_reason, created_at, updated_at) VALUES
  ('rescore', 'wallet', '0x1111111111111111111111111111111111111111', 'acct:1', 'due', 1767225600000, 0, NULL, 1767225600000, 1767225600000),
  ('rescore', 'wallet', '0x2222222222222222222222222222222222222222', 'acct:1', 'failed_parked', 1767225600000, 5, '5 consecutive failures; last: rate_limited', 1767225600000, 1767225600000);
