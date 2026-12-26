-- 0089 stored health of blockchain endpoints (#209).
-- Store: worker/lib/chain/health-store-d1.js. Contract: docs/data-contracts/endpoint-health.md.
--
-- Additive: one new table and its index. Nothing in production writes it yet:
-- starting the probe is an owner decision.
--
-- Bounded: one row per endpoint per UTC day, with a size limit on every text
-- column. A snapshot is folded into the day's row; there are no rows per
-- request or probe. How long days are kept is an open owner decision (#193),
-- so the caller of prune() passes it.
--
-- Registry ids only: the checks refuse a value shaped like a URL, a path or an
-- IP address. There is no foreign key: the history of an endpoint outlives it.
CREATE TABLE IF NOT EXISTS endpoint_health_daily (
  endpoint_id              TEXT NOT NULL CHECK (length(endpoint_id) BETWEEN 1 AND 128 AND endpoint_id NOT GLOB '*[^A-Za-z0-9_.:-]*' AND endpoint_id NOT LIKE '%localhost%' AND endpoint_id NOT LIKE 'bind:%' AND endpoint_id NOT GLOB '*[0-9].[0-9]*.[0-9]*.[0-9]*'),
  day                      TEXT NOT NULL CHECK (length(day) = 10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  chain_id                 TEXT CHECK (chain_id IS NULL OR (length(chain_id) BETWEEN 1 AND 64 AND chain_id NOT GLOB '*[^A-Za-z0-9_.:-]*')),
  snapshots                INTEGER NOT NULL CHECK (typeof(snapshots) = 'integer' AND snapshots >= 1),
  health                   TEXT NOT NULL CHECK (health IN ('healthy','degraded','unhealthy','unknown')),
  worst_health             TEXT NOT NULL CHECK (worst_health IN ('healthy','degraded','unhealthy','unknown')),
  reasons_json             TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reasons_json) AND length(reasons_json) <= 4096 AND reasons_json NOT LIKE '%/%'),
  last_verified_number     INTEGER CHECK (typeof(last_verified_number) IN ('null','integer') AND coalesce(last_verified_number, 0) >= 0),
  last_verified_hash       TEXT CHECK (last_verified_hash IS NULL OR (length(last_verified_hash) BETWEEN 1 AND 128 AND last_verified_hash NOT GLOB '*[^A-Za-z0-9]*')),
  last_verified_at         INTEGER CHECK (typeof(last_verified_at) IN ('null','integer')),
  head_lag_blocks          INTEGER CHECK (typeof(head_lag_blocks) IN ('null','integer') AND coalesce(head_lag_blocks, 0) >= 0),
  max_head_lag_blocks      INTEGER CHECK (typeof(max_head_lag_blocks) IN ('null','integer') AND coalesce(max_head_lag_blocks, 0) >= 0),
  finalized_lag_blocks     INTEGER CHECK (typeof(finalized_lag_blocks) IN ('null','integer') AND coalesce(finalized_lag_blocks, 0) >= 0),
  max_finalized_lag_blocks INTEGER CHECK (typeof(max_finalized_lag_blocks) IN ('null','integer') AND coalesce(max_finalized_lag_blocks, 0) >= 0),
  reorg_depth_latest       INTEGER CHECK (typeof(reorg_depth_latest) IN ('null','integer') AND coalesce(reorg_depth_latest, 0) >= 0),
  reorg_depth_max          INTEGER CHECK (typeof(reorg_depth_max) IN ('null','integer') AND coalesce(reorg_depth_max, 0) >= 0),
  -- { class: { p95_ms, samples } }, latest snapshot
  latency_json             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(latency_json) AND length(latency_json) <= 4096 AND latency_json NOT LIKE '%/%'),
  -- { class: highest p95_ms of the day }
  max_p95_json             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(max_p95_json) AND length(max_p95_json) <= 4096 AND max_p95_json NOT LIKE '%/%'),
  errors_total             INTEGER CHECK (typeof(errors_total) IN ('null','integer') AND coalesce(errors_total, 0) >= 0),
  requests                 INTEGER CHECK (typeof(requests) IN ('null','integer') AND coalesce(requests, 0) >= 0),
  error_rate               REAL CHECK (typeof(error_rate) IN ('null','real') AND coalesce(error_rate, 0) BETWEEN 0 AND 1),
  error_by_code_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(error_by_code_json) AND length(error_by_code_json) <= 4096 AND error_by_code_json NOT LIKE '%/%'),
  divergence_count         INTEGER CHECK (typeof(divergence_count) IN ('null','integer') AND coalesce(divergence_count, 0) >= 0),
  divergence_latest_json   TEXT CHECK (divergence_latest_json IS NULL OR (json_valid(divergence_latest_json) AND length(divergence_latest_json) <= 4096 AND divergence_latest_json NOT LIKE '%/%')),
  fallback_state           TEXT CHECK (fallback_state IS NULL OR fallback_state IN ('serving','standby','failed_over_from','failed_over_to','quarantined')),
  last_switch_at           INTEGER CHECK (typeof(last_switch_at) IN ('null','integer')),
  probed_at                INTEGER CHECK (typeof(probed_at) IN ('null','integer')),
  probe_ok                 INTEGER CHECK (probe_ok IS NULL OR probe_ok IN (0, 1)),
  -- when the snapshot that supplied the latest values was taken (ms)
  observed_at              INTEGER NOT NULL CHECK (typeof(observed_at) = 'integer'),
  PRIMARY KEY (endpoint_id, day)
);
-- For prune(), which deletes by day.
CREATE INDEX IF NOT EXISTS idx_endpoint_health_daily_day ON endpoint_health_daily (day);
