-- Populated-upgrade seed (#82), applied once 0027 has run: observation rows
-- and one computed and one withheld derived row in cap_observations and
-- fdv_observations, so 0042's derived-row guards are created over existing
-- rows and those rows are compared after every later migration. Synthetic
-- values only; inputs are ingested before the derived rows are recorded.

INSERT INTO price_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, evidence_hash, status, reason, supersedes, quote_currency, price, source_kind, aggregation_method) VALUES
  ('pobs_fixture_1', 'asset', 'ast_01jf00000000000000000000a1', 1767225600000, 1767225601000, 0, 'src:fixture-price', 'fixture://price/1', NULL, 'observed', NULL, NULL, 'USD', '1.25', 'aggregator', 'vwap');
INSERT INTO supply_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, evidence_hash, status, reason, supersedes, definition, amount_base, decimals, units, attribution, methodology_ref, chain_ref, block_ref) VALUES
  ('sobs_fixture_circ', 'asset', 'ast_01jf00000000000000000000a1', 1767225600000, 1767225601000, 0, 'src:fixture-supply', 'fixture://supply/1', NULL, 'observed', NULL, NULL, 'circulating', '1000000000000000000000', 18, 'token', 'issuer_reported', 'fixture://method/1', NULL, NULL),
  ('sobs_fixture_max', 'asset', 'ast_01jf00000000000000000000a1', 1767225600000, 1767225601000, 0, 'src:fixture-supply', 'fixture://supply/2', NULL, 'observed', NULL, NULL, 'max', '2000000000000000000000', 18, 'token', 'issuer_reported', 'fixture://method/1', NULL, NULL);
INSERT INTO fx_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, evidence_hash, status, reason, supersedes, base, quote, rate, fx_date) VALUES
  ('fxobs_fixture_1', 'fx_pair', 'USD/EUR', 1767225600000, 1767225601000, 0, 'src:fixture-fx', 'fixture://fx/1', NULL, 'observed', NULL, NULL, 'USD', 'EUR', '0.92', '2026-01-01');
INSERT INTO tvl_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, evidence_hash, status, reason, supersedes, tvl_usd) VALUES
  ('tobs_fixture_1', 'protocol', 'fixture-protocol', 1767225600000, 1767225601000, 0, 'src:fixture-tvl', 'fixture://tvl/1', NULL, 'unavailable', 'provider-timeout', NULL, NULL);

INSERT INTO cap_observations (cap_id, subject_type, subject_id, effective_at, measure, currency, value, exact, sort_key, price_obs_id, supply_obs_id, fx_obs_id, fx_staleness_ms, price_staleness_ms, supply_staleness_ms, arithmetic_version, source_policy_version, status, exclusion_reason, recorded_at, supersedes) VALUES
  ('cap_fixture_1', 'asset', 'ast_01jf00000000000000000000a1', 1767225600000, 'circulating_market_cap', 'USD', '1250.000000', '1250', 'fixture-sort-0001250', 'pobs_fixture_1', 'sobs_fixture_circ', NULL, NULL, 0, 0, 'arith-fixture-1', NULL, 'computed', NULL, 1767225602000, NULL),
  ('cap_fixture_2', 'asset', 'ast_01jf00000000000000000000a1', 1767312000000, 'circulating_market_cap', 'USD', NULL, NULL, NULL, NULL, 'sobs_fixture_circ', NULL, NULL, NULL, 0, 'arith-fixture-1', NULL, 'withheld', 'no-price', 1767312000000, NULL);
INSERT INTO fdv_observations (fdv_id, subject_type, subject_id, effective_at, measure, currency, value, exact, sort_key, price_obs_id, supply_obs_id, fx_obs_id, fx_staleness_ms, price_staleness_ms, supply_staleness_ms, arithmetic_version, source_policy_version, status, exclusion_reason, recorded_at, supersedes) VALUES
  ('fdv_fixture_1', 'asset', 'ast_01jf00000000000000000000a1', 1767225600000, 'fully_diluted_valuation', 'USD', '2500.000000', '2500', 'fixture-sort-0002500', 'pobs_fixture_1', 'sobs_fixture_max', NULL, NULL, 0, 0, 'arith-fixture-1', NULL, 'computed', NULL, 1767225602000, NULL),
  ('fdv_fixture_2', 'asset', 'ast_01jf00000000000000000000a1', 1767312000000, 'fully_diluted_valuation', 'USD', NULL, NULL, NULL, NULL, 'sobs_fixture_max', NULL, NULL, NULL, 0, 'arith-fixture-1', NULL, 'withheld', 'no-price', 1767312000000, NULL);
