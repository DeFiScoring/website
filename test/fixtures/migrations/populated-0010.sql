-- Populated previous-schema fixture, stage 1: rows as a 0010-era database
-- holds them, seeded BEFORE 0011 rebuilds alert_deliveries.
--
-- Synthetic data only: example.test addresses, 0x-addresses made of repeated
-- digits, no production rows. Used by test/migrations-order.mjs (#82, #200).
-- Times are unix ms around 2026-01-01.

INSERT INTO users (id, primary_wallet, email, display_name, is_admin, created_at, last_login_at, suspended_at) VALUES
  ('usr_admin',  '0x1111111111111111111111111111111111111111', 'admin@example.test', 'Admin',   1, 1767225600000, 1767312000000, NULL),
  ('usr_pro',    '0x2222222222222222222222222222222222222222', 'pro@example.test',   'Pro',     0, 1767225600000, 1767312000000, NULL),
  ('usr_free',   '0x3333333333333333333333333333333333333333', NULL,                 NULL,      0, 1767225600000, 1767225600000, NULL),
  ('usr_susp',   '0x4444444444444444444444444444444444444444', 'susp@example.test',  'Paused',  0, 1767225600000, 1767225600000, 1767398400000);

-- usr_pro links a second wallet; its secondary is mixed-case as SIWE gives it.
INSERT INTO wallet_connections (user_id, wallet_address, label, signature, message_hash, is_primary, connected_at, last_seen_at, tags) VALUES
  ('usr_admin', '0x1111111111111111111111111111111111111111', NULL,        '0xsig1', '0xmh1', 1, 1767225600000, 1767312000000, NULL),
  ('usr_pro',   '0x2222222222222222222222222222222222222222', 'Hot',       '0xsig2', '0xmh2', 1, 1767225600000, 1767312000000, '["trading"]'),
  ('usr_pro',   '0x5555555555555555555555555555555555555555', 'Ledger Cold','0xsig5','0xmh5', 0, 1767230000000, 1767300000000, '["cold","long-term"]'),
  ('usr_free',  '0x3333333333333333333333333333333333333333', NULL,        '0xsig3', '0xmh3', 1, 1767225600000, 1767225600000, NULL),
  ('usr_susp',  '0x4444444444444444444444444444444444444444', NULL,        '0xsig4', '0xmh4', 1, 1767225600000, 1767225600000, NULL);

INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at, user_agent_hash) VALUES
  ('ses_admin', 'usr_admin', '0x1111111111111111111111111111111111111111', 1767312000000, 1769904000000, 1767312000000, 'uah1'),
  ('ses_pro_a', 'usr_pro',   '0x2222222222222222222222222222222222222222', 1767312000000, 1769904000000, 1767312000000, 'uah2'),
  ('ses_pro_b', 'usr_pro',   '0x5555555555555555555555555555555555555555', 1767300000000, 1769892000000, 1767300000000, NULL),
  ('ses_old',   'usr_free',  '0x3333333333333333333333333333333333333333', 1764547200000, 1767139200000, 1764547200000, NULL);

INSERT INTO subscriptions (user_id, tier, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, metadata, created_at, updated_at) VALUES
  ('usr_pro',   'pro',  'cus_test_pro', 'sub_test_pro', 'active',   1769904000000, 0, '{"source":"fixture"}', 1767225600000, 1767312000000),
  ('usr_susp',  'plus', 'cus_test_sus', 'sub_test_sus', 'past_due', 1767398400000, 1, NULL,                   1767225600000, 1767398400000);

INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES
  ('usr_pro',  'alerts.created.month', 3, 1767225600000, 1769904000000),
  ('usr_free', 'ai.explain.day',       1, 1767225600000, 1767312000000);

INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, verification_token, created_at, verified_at, secret) VALUES
  ('chn_email', 'usr_pro', 'email',   'pro@example.test',                 'Inbox', 1, NULL,      1767225600000, 1767226000000, NULL),
  ('chn_hook',  'usr_pro', 'webhook', 'https://hooks.example.test/defi',  'Ops',   1, NULL,      1767225600000, 1767226000000, 'whsec_fixture'),
  ('chn_unver', 'usr_free','telegram','123456789',                         NULL,   0, 'tok_123', 1767225600000, NULL,          NULL);

INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, cooldown_secs, last_fired_at, last_value, created_at, updated_at) VALUES
  ('rul_hf',    'usr_pro',  '0x2222222222222222222222222222222222222222', 'health_factor', '{"below":1.2}', '["email","webhook"]', 1, 3600, 1767300000000, '{"hf":1.1}', 1767225600000, 1767300000000),
  ('rul_score', 'usr_pro',  '0x5555555555555555555555555555555555555555', 'score_change',  '{"points":25}', '["email"]',           1, 86400, NULL,         NULL,         1767225600000, 1767225600000),
  ('rul_free',  'usr_free', '0x3333333333333333333333333333333333333333', 'price',         '{"token":"ETH","below":1000}', '["telegram"]', 0, 3600, NULL, NULL, 1767225600000, 1767225600000);

INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at) VALUES
  ('dlv_sent',   'rul_hf', 'chn_email', 'usr_pro', 1767300000000, 'sent',   '{"hf":1.1}', NULL,          1767300001000),
  ('dlv_failed', 'rul_hf', 'chn_hook',  'usr_pro', 1767300000000, 'failed', '{"hf":1.1}', 'HTTP 502',    NULL);

-- A legacy row whose channel no longer exists (written before foreign keys
-- were enforced on this database). 0011 must carry it over with a NULL
-- channel_id instead of dropping it.
PRAGMA foreign_keys = OFF;
INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at) VALUES
  ('dlv_orphan', 'rul_hf', 'chn_deleted', 'usr_pro', 1767290000000, 'sent', '{"hf":1.15}', NULL, 1767290001000);
PRAGMA foreign_keys = ON;

INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES
  ('nte_1', 'usr_susp', 'usr_admin', 'Chargeback opened; suspended pending review.', 1767398400000, 1767398400000);

INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, before_json, after_json, ip_hash, created_at) VALUES
  ('aud_1', 'usr_admin', '0x1111111111111111111111111111111111111111', 'user.suspend', 'user', 'usr_susp', '{"suspended_at":null}', '{"suspended_at":1767398400000}', 'iph1', 1767398400000);

INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, governance, account_age, raw_h_s, source_json, computed_at) VALUES
  ('0x2222222222222222222222222222222222222222', 712, 80, 60, 40, 90, 68.5, '{"fixture":true}', 1767300000000),
  ('0x2222222222222222222222222222222222222222', 705, 78, 60, 40, 90, 67.0, '{"fixture":true}', 1767200000000),
  ('0x3333333333333333333333333333333333333333', 300, 0,  0,  0,  10, 0,    '{"fixture":true}', 1767225600000);

INSERT INTO watchlists (wallet, item, kind, label, alert_threshold, added_at) VALUES
  ('0x2222222222222222222222222222222222222222', 'aave-v3', 'protocol', 'Aave', 60, 1767225600000);

INSERT INTO community_votes (wallet, protocol_slug, vote, comment, created_at, updated_at) VALUES
  ('0x2222222222222222222222222222222222222222', 'aave-v3', 1, NULL, 1767225600000, 1767225600000);

INSERT INTO intel_events (id, hashed_wallet, event_type, defi_score, risk_profile, chain, metadata, created_at) VALUES
  ('evt_1', 'hw_fixture', 'score_render', 712, 'Moderate', 'ethereum', '{}', 1767300000000);

INSERT INTO intel_daily_aggregates (date, chain, total_events, unique_wallets, score_sum, score_count, aggressive_count, conservative_count, moderate_count, unlimited_approvals_count) VALUES
  ('2026-01-02', 'ethereum', 1, 1, 712, 1, 0, 0, 1, 0);

INSERT INTO chatbot_leads (email, source, consented_at, last_seen_at, sessions_count, last_risk_profile, marketing_opt_out) VALUES
  ('lead@example.test', 'chatbot', 1767225600000, 1767300000000, 2, 'Moderate', 0);

INSERT INTO siwe_nonces (nonce, issued_at, expires_at) VALUES
  ('nonce_fixture', 1767312000000, 1767312300000);
