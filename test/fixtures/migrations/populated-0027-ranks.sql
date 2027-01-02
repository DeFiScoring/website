-- Populated-upgrade seed (#169), applied once 0027 has run: one cohort ranked
-- at one time and later corrected, and one build that stayed incomplete, so
-- 0077 adds its column and replaces the frozen-content trigger on a table that
-- holds rows. Written in the order the builder writes: a building header, its
-- rows, then the final status. Synthetic values only.

INSERT INTO rank_snapshots (snapshot_id, cohort_id, revision, snapshot_at, measure, max_observation_age_s, tie_policy, inclusion_policy_version, source_policy_version, netting_policy_version, arithmetic_version, builder_version, n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, coverage, content_hash, status, supersedes, restatement_note, created_at) VALUES
  ('rsn:fixture-ranks:r1', 'fixture-ranks', 1, '2026-01-03T00:00:00.000Z', 'circulating_market_cap_usd', 86400, '{"version":"1.0.0"}', '1.0.0', '1.0.0', '1.0.0', '1.0.0', '1.0.0', 2, 2, 1, 1, 0, 0, NULL,
   'e100000000000000000000000000000000000000000000000000000000000001', 'building', NULL, NULL, '2026-01-03T00:05:00.000Z');
INSERT INTO rank_snapshot_rows (snapshot_id, subject_type, subject_id, row_status, rank, reason, cap_status, cap_value, cap_exact, inputs) VALUES
  ('rsn:fixture-ranks:r1', 'asset', 'ast_fixture_a', 'ranked',   1,    NULL,          'computed', '1000000.000000', '1000000', '{"price_obs_id":"fixture-price","supply_obs_id":"fixture-supply"}'),
  ('rsn:fixture-ranks:r1', 'asset', 'ast_fixture_b', 'withheld', NULL, 'stale-input', NULL,       NULL,             NULL,      'null');
UPDATE rank_snapshots SET status = 'published', published_at = '2026-01-03T00:05:00.000Z' WHERE snapshot_id = 'rsn:fixture-ranks:r1';

INSERT INTO rank_snapshots (snapshot_id, cohort_id, revision, snapshot_at, measure, max_observation_age_s, tie_policy, inclusion_policy_version, source_policy_version, netting_policy_version, arithmetic_version, builder_version, n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, coverage, content_hash, status, supersedes, restatement_note, created_at) VALUES
  ('rsn:fixture-ranks:r2', 'fixture-ranks', 2, '2026-01-03T00:00:00.000Z', 'circulating_market_cap_usd', 86400, '{"version":"1.0.0"}', '1.0.0', '1.0.0', '1.0.0', '1.0.0', '1.0.0', 1, 1, 1, 0, 0, 0, NULL,
   'e200000000000000000000000000000000000000000000000000000000000002', 'building', 'rsn:fixture-ranks:r1', 'populated-upgrade fixture: corrigé', '2026-01-04T00:05:00.000Z');
INSERT INTO rank_snapshot_rows (snapshot_id, subject_type, subject_id, row_status, rank, reason, cap_status, cap_value, cap_exact, inputs) VALUES
  ('rsn:fixture-ranks:r2', 'asset', 'ast_fixture_a', 'ranked', 1, NULL, 'computed', '1000000.000001', '1000000.0000005000000001', '{"price_obs_id":"fixture-price-2","supply_obs_id":"fixture-supply"}');
UPDATE rank_snapshots SET status = 'published', published_at = '2026-01-04T00:05:00.000Z' WHERE snapshot_id = 'rsn:fixture-ranks:r2';
UPDATE rank_snapshots SET status = 'restated', superseded_by = 'rsn:fixture-ranks:r2' WHERE snapshot_id = 'rsn:fixture-ranks:r1';

INSERT INTO rank_snapshots (snapshot_id, cohort_id, revision, snapshot_at, measure, max_observation_age_s, tie_policy, inclusion_policy_version, source_policy_version, netting_policy_version, arithmetic_version, builder_version, n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, coverage, content_hash, status, incomplete_reason, supersedes, restatement_note, created_at) VALUES
  ('rsn:fixture-ranks:incomplete', 'fixture-ranks', 1, '2026-01-05T00:00:00.000Z', 'circulating_market_cap_usd', 86400, '{"version":"1.0.0"}', '1.0.0', '1.0.0', '1.0.0', '1.0.0', '1.0.0', 0, 0, 0, 0, 0, 0, NULL,
   'e300000000000000000000000000000000000000000000000000000000000003', 'incomplete', 'crawl-incomplete', NULL, NULL, '2026-01-05T00:05:00.000Z');
