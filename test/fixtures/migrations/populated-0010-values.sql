-- Populated previous-schema fixture, stage 1b: edge values on 0010-era
-- tables, seeded right after populated-0010.sql and BEFORE 0011.
--
-- Synthetic data only (example.test, repeated-digit addresses). Used by
-- test/migrations-order.mjs, which reads INTEGER as BigInt, so each value
-- below must come back with the same storage class and every digit:
--   * millisecond timestamps that are not whole seconds;
--   * a 64-bit integer past 2^53 (a JavaScript number cannot hold it);
--   * REALs that do not survive rounding to fewer digits;
--   * columns left to their DEFAULT, and NULLs in nullable columns;
--   * a second rule with queued and suppressed deliveries, so 0011's
--     ON DELETE CASCADE (rule) and SET NULL (channel) can be exercised on
--     rows copied by the rebuild;
--   * an AUTOINCREMENT counter above the highest surviving id (the newest
--     score was deleted), so a rebuild that resets the counter would reissue
--     a deleted id.

-- Defaults: is_admin, tier, status and cancel_at_period_end are omitted.
INSERT INTO users (id, primary_wallet, email, display_name, created_at, last_login_at) VALUES
  ('usr_dflt', '0x8888888888888888888888888888888888888888', NULL, NULL, 1767225600001, 1767225600002);
INSERT INTO subscriptions (user_id, stripe_customer_id, created_at, updated_at) VALUES
  ('usr_dflt', NULL, 1767225600001, 1767225600001);

-- Defaults: channels_json, is_active and cooldown_secs are omitted.
INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES
  ('rul_dflt', 'usr_dflt', '0x8888888888888888888888888888888888888888', 'liquidation_risk', '{"below":1.05}', 1767225600001, 1767225600001);

INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at) VALUES
  ('dlv_queued',     'rul_score', 'chn_email', 'usr_pro', 1767300000123, 'queued',     '{"points":-31,"from":712,"to":681}', NULL,             NULL),
  ('dlv_suppressed', 'rul_score', 'chn_email', 'usr_pro', 1767300000999, 'suppressed', '{"points":-26}',                       'cooldown_active', NULL);

-- REALs: 0.1 + 0.2 as stored by IEEE-754, and 17 significant digits.
INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, governance, account_age, raw_h_s, source_json, computed_at) VALUES
  ('0x8888888888888888888888888888888888888888', 501, 12.345678901234567, NULL, NULL, 0.30000000000000004, 50.12345678901234, NULL, 1767300000001);
-- The newest score is deleted; sqlite_sequence keeps its id.
INSERT INTO health_scores (wallet, score, raw_h_s, computed_at) VALUES
  ('0x8888888888888888888888888888888888888888', 499, 49.9, 1767300000002);
DELETE FROM health_scores WHERE computed_at = 1767300000002;

-- 9007199254740993 = 2^53 + 1; the counts are left to their DEFAULT 0.
INSERT INTO intel_daily_aggregates (date, chain, total_events, score_sum) VALUES
  ('2026-01-03', 'arbitrum', 3, 9007199254740993);
