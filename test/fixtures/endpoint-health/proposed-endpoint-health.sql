-- PROPOSED, not a migration. Endpoint health aggregates for #209.
-- ---------------------------------------------------------------------------
-- Store: worker/lib/chain/health-store-d1.js. Contract: docs/data-contracts/endpoint-health.md.
-- Tested by test/endpoint-health.mjs on the node:sqlite D1 shim, applied on top
-- of the real migrations. A migration slot is requested from S03 (#200); until
-- it is granted, nothing in production creates or writes this table.
--
-- Bounded by construction: one row per (endpoint, UTC day). A snapshot of the
-- in-memory recorder (health.js) is folded into that row: the latest values
-- overwrite (only when newer), maxima and the snapshot count accumulate. There
-- are no per-request rows. Retention is a caller-supplied number of days:
-- the duration is an open owner decision (#193 `retention-durations`).
--
-- Registry ids only. No column holds a URL, host or credential; CHECKs refuse
-- an id or code that looks like a URL.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS endpoint_health_daily (
  endpoint_id              TEXT NOT NULL CHECK (length(endpoint_id) BETWEEN 1 AND 128 AND endpoint_id NOT LIKE '%://%' AND endpoint_id NOT LIKE '%/%'),
  day                      TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  chain_id                 TEXT CHECK (chain_id IS NULL OR (length(chain_id) BETWEEN 1 AND 64 AND chain_id NOT LIKE '%/%')),
  snapshots                INTEGER NOT NULL CHECK (snapshots >= 1),
  health                   TEXT NOT NULL CHECK (health IN ('healthy','degraded','unhealthy','unknown')),
  worst_health             TEXT NOT NULL CHECK (worst_health IN ('healthy','degraded','unhealthy','unknown')),
  reasons_json             TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reasons_json) AND reasons_json NOT LIKE '%://%'),
  last_verified_number     INTEGER CHECK (last_verified_number IS NULL OR last_verified_number >= 0),
  last_verified_hash       TEXT CHECK (last_verified_hash IS NULL OR last_verified_hash NOT LIKE '%://%'),
  last_verified_at         INTEGER,
  head_lag_blocks          INTEGER,
  max_head_lag_blocks      INTEGER,
  finalized_lag_blocks     INTEGER,
  max_finalized_lag_blocks INTEGER,
  reorg_depth_latest       INTEGER CHECK (reorg_depth_latest IS NULL OR reorg_depth_latest >= 0),
  reorg_depth_max          INTEGER CHECK (reorg_depth_max IS NULL OR reorg_depth_max >= 0),
  latency_json             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(latency_json)),       -- { class: { p95_ms, samples } }, latest
  max_p95_json             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(max_p95_json)),       -- { class: max p95_ms over the day }
  errors_total             INTEGER CHECK (errors_total IS NULL OR errors_total >= 0),
  requests                 INTEGER CHECK (requests IS NULL OR requests >= 0),
  error_rate               REAL CHECK (error_rate IS NULL OR (error_rate >= 0 AND error_rate <= 1)),
  error_by_code_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(error_by_code_json)),
  divergence_count         INTEGER CHECK (divergence_count IS NULL OR divergence_count >= 0),
  divergence_latest_json   TEXT CHECK (divergence_latest_json IS NULL OR (json_valid(divergence_latest_json) AND divergence_latest_json NOT LIKE '%://%')),
  fallback_state           TEXT CHECK (fallback_state IS NULL OR fallback_state IN ('serving','standby','failed_over_from','failed_over_to','quarantined')),
  last_switch_at           INTEGER,
  probed_at                INTEGER,
  probe_ok                 INTEGER CHECK (probe_ok IS NULL OR probe_ok IN (0, 1)),
  observed_at              INTEGER NOT NULL,            -- the snapshot time the latest values belong to
  PRIMARY KEY (endpoint_id, day)
);
CREATE INDEX IF NOT EXISTS idx_endpoint_health_daily_day ON endpoint_health_daily (day);
