// worker/lib/chain/health-store-d1.js
// ----------------------------------------------------------------------------
// Durable, bounded storage for endpoint health aggregates (#209 §2).
// Contract: docs/data-contracts/endpoint-health.md
// Schema: migrations/0089_endpoint_health.sql. Nothing in production writes the
// table: no cron or route calls this module's writers, and starting a probe is
// an owner decision. The admin node routes read it through health-view.js.
//
//   const store = createD1HealthStore(env.HEALTH_DB);
//   await recordHealthSnapshot({ recorder, endpoints, thresholdsFor, store, now });  // never throws
//   await store.recordSnapshot(rows, now);           // the raw write: one upsert per endpoint, one batch
//   await store.prune({ retentionDays, now });       // retention: owner decision (#193)
//
// Storage is one row per (endpoint, UTC day). A snapshot folds into it:
//   * latest values (health, the seven metric groups, probe) overwrite only
//     when the snapshot is at least as new as the stored one, so a late or
//     replayed snapshot cannot move the row backwards;
//   * maxima (head and finalized lag, reorg depth, p95 per class) and the
//     worst health of the day accumulate whatever the order;
//   * `snapshots` counts the folds; writing the newest snapshot again does not
//     count twice, so a retry after a lost answer is safe.
// Growth is therefore one row per endpoint per day whatever the probe or
// request rate, and `prune` removes days older than the retention window.
//
// Registry ids only: a row never holds a locator, URL, host or credential.
// The admin view this stores already carries none; values shaped like a
// location are refused before writing, and the schema refuses them again.
// ----------------------------------------------------------------------------

import { HEALTH_STATES, FALLBACK_STATES, LATENCY_CLASSES, adminHealthView } from "./health.js";
import { ERROR_CODES } from "./interface.js";

export const HEALTH_TABLE = "endpoint_health_daily";
const WORST = { healthy: 0, unknown: 1, degraded: 2, unhealthy: 3 };

export class HealthStoreError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

/** UTC day of a millisecond timestamp, as YYYY-MM-DD. */
export function dayOf(ms) {
  if (!Number.isFinite(ms)) throw new HealthStoreError("time_required");
  return new Date(ms).toISOString().slice(0, 10);
}

/** A URL, path, IP address, localhost or a credential reference (bind:NAME). */
export const looksLikeLocation = (v) => typeof v === "string" && /\/|localhost|^bind:|\d\.\d+\.\d+\.\d/i.test(v);
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const isRegistryId = (v) => typeof v === "string" && ID.test(v) && !looksLikeLocation(v);
export const isBlockHash = (v) => typeof v === "string" && /^[A-Za-z0-9]{1,128}$/.test(v);
/** A reason is a code, or code:detail. No dots, so never a host name. */
const REASON = /^[a-z0-9_]{1,40}(?::[a-z0-9_]{1,40})?$/;
const json = (v) => JSON.stringify(v ?? null);

/** One admin-view row ({ endpoint_id, chain_id, health, reasons, metrics }) → column values. */
export function snapshotColumns(row, now) {
  if (!row || typeof row.endpoint_id !== "string" || !row.endpoint_id) throw new HealthStoreError("endpoint_id_required");
  for (const [k, v] of [["endpoint_id", row.endpoint_id], ["chain_id", row.chain_id]]) {
    if (v != null && !isRegistryId(v)) throw new HealthStoreError("location_shaped_id", { field: k });
  }
  if (!HEALTH_STATES.includes(row.health)) throw new HealthStoreError("health_state_invalid", { endpoint_id: row.endpoint_id });
  const m = row.metrics || null;
  const reasons = (row.reasons || []).map(String);
  if (!reasons.every((x) => REASON.test(x) && !looksLikeLocation(x))) throw new HealthStoreError("location_shaped_reason", { endpoint_id: row.endpoint_id });
  const lat = m ? m.latency || {} : {};
  const p95 = Object.fromEntries(Object.entries(lat).filter(([, v]) => v && v.p95_ms != null).map(([k, v]) => [k, v.p95_ms]));
  const fb = m && m.fallback ? m.fallback.state : null;
  if (fb != null && !FALLBACK_STATES.includes(fb)) throw new HealthStoreError("fallback_state_invalid", { endpoint_id: row.endpoint_id });
  const div = m && m.divergence ? m.divergence.latest : null;
  // Closed key sets keep the row bounded; hashes and ids are checked by shape.
  const by = m && m.errors ? m.errors.by_code || {} : {};
  const lv = m ? m.last_verified : null;
  const bad = (f) => { throw new HealthStoreError("value_invalid", { endpoint_id: row.endpoint_id, field: f }); };
  if (!Object.keys(lat).every((k) => LATENCY_CLASSES.includes(k))) bad("latency");
  if (!Object.keys(by).every((k) => ERROR_CODES.includes(k))) bad("errors");
  if (lv && lv.hash != null && !isBlockHash(lv.hash)) bad("last_verified");
  if (div && ([div.endpoint_hash, div.reference_hash].some((h) => h != null && !isBlockHash(h)) || (div.reference_endpoint != null && !isRegistryId(div.reference_endpoint)))) bad("divergence");
  return {
    endpoint_id: row.endpoint_id, day: dayOf(now), chain_id: row.chain_id ?? (m ? m.chain_id : null) ?? null,
    health: row.health, reasons_json: json(reasons),
    last_verified_number: m && m.last_verified ? m.last_verified.number : null,
    last_verified_hash: m && m.last_verified ? m.last_verified.hash : null,
    last_verified_at: m && m.last_verified ? m.last_verified.at : null,
    head_lag_blocks: m ? m.head_lag_blocks : null,
    finalized_lag_blocks: m ? m.finalized_lag_blocks : null,
    reorg_depth_latest: m && m.reorg_depth ? m.reorg_depth.latest : null,
    reorg_depth_max: m && m.reorg_depth ? m.reorg_depth.max : null,
    latency_json: json(lat), p95_json: json(p95),
    errors_total: m && m.errors ? m.errors.total : null,
    requests: m && m.errors ? m.errors.requests : null,
    error_rate: m && m.errors ? m.errors.rate : null,
    error_by_code_json: json(by),
    divergence_count: m && m.divergence ? m.divergence.count : null,
    divergence_latest_json: div ? json({ block: div.block, endpoint_hash: div.endpoint_hash, reference_hash: div.reference_hash, reference_endpoint: div.reference_endpoint, at: div.at }) : null,
    fallback_state: fb, last_switch_at: m && m.fallback ? m.fallback.last_switch_at : null,
    probed_at: m ? m.probed_at : null, probe_ok: m ? (m.probe_ok == null ? null : m.probe_ok ? 1 : 0) : null,
    observed_at: now,
  };
}

// Latest-value columns: overwritten only by a snapshot at least as new.
const LATEST = [
  "chain_id", "health", "reasons_json", "last_verified_number", "last_verified_hash", "last_verified_at",
  "head_lag_blocks", "finalized_lag_blocks", "reorg_depth_latest", "latency_json", "errors_total", "requests",
  "error_rate", "error_by_code_json", "divergence_count", "divergence_latest_json", "fallback_state",
  "last_switch_at", "probed_at", "probe_ok", "observed_at",
];
const newer = `excluded.observed_at >= ${HEALTH_TABLE}.observed_at`;
const maxOf = (col, src = `excluded.${col}`) =>
  `CASE WHEN ${src} IS NULL THEN ${HEALTH_TABLE}.${col} WHEN ${HEALTH_TABLE}.${col} IS NULL THEN ${src} ELSE max(${HEALTH_TABLE}.${col}, ${src}) END`;
const worstSql = (a, b) => `CASE WHEN (${rankSql(a)}) >= (${rankSql(b)}) THEN ${a} ELSE ${b} END`;
const rankSql = (c) => `CASE ${c} ${Object.entries(WORST).map(([k, v]) => `WHEN '${k}' THEN ${v}`).join(" ")} END`;

const UPSERT = `
INSERT INTO ${HEALTH_TABLE} (endpoint_id, day, snapshots, worst_health, max_head_lag_blocks, max_finalized_lag_blocks,
  reorg_depth_max, max_p95_json, ${LATEST.join(", ")})
VALUES (?, ?, 1, ?, ?, ?, ?, ?, ${LATEST.map(() => "?").join(", ")})
ON CONFLICT (endpoint_id, day) DO UPDATE SET
  snapshots = ${HEALTH_TABLE}.snapshots + (excluded.observed_at <> ${HEALTH_TABLE}.observed_at),
  worst_health = ${worstSql(`${HEALTH_TABLE}.worst_health`, "excluded.worst_health")},
  max_head_lag_blocks = ${maxOf("max_head_lag_blocks")},
  max_finalized_lag_blocks = ${maxOf("max_finalized_lag_blocks")},
  reorg_depth_max = ${maxOf("reorg_depth_max")},
  max_p95_json = (SELECT json_group_object(k, m) FROM (
      SELECT key AS k, max(value) AS m FROM (
        SELECT key, value FROM json_each(${HEALTH_TABLE}.max_p95_json)
        UNION ALL SELECT key, value FROM json_each(excluded.max_p95_json))
      GROUP BY key ORDER BY key)),
  ${LATEST.map((c) => `${c} = CASE WHEN ${newer} THEN excluded.${c} ELSE ${HEALTH_TABLE}.${c} END`).join(",\n  ")}`;

export function createD1HealthStore(db) {
  if (!db || typeof db.prepare !== "function") throw new HealthStoreError("db_required");

  /** Fold one snapshot of admin-view rows into today's rows, in one batch. */
  async function recordSnapshot(rows, now) {
    if (!Number.isFinite(now)) throw new HealthStoreError("time_required");
    const cols = (rows || []).map((r) => snapshotColumns(r, now));
    if (!cols.length) return { written: 0 };
    const stmts = cols.map((c) => db.prepare(UPSERT).bind(
      c.endpoint_id, c.day, c.health, c.head_lag_blocks, c.finalized_lag_blocks, c.reorg_depth_max, c.p95_json,
      ...LATEST.map((k) => c[k])));
    await db.batch(stmts);
    return { written: cols.length, day: cols[0].day };
  }

  const parse = (r) => r && ({
    endpoint_id: r.endpoint_id, day: r.day, chain_id: r.chain_id, snapshots: r.snapshots,
    health: r.health, worst_health: r.worst_health, reasons: JSON.parse(r.reasons_json),
    metrics: {
      endpoint_id: r.endpoint_id, chain_id: r.chain_id,
      last_verified: r.last_verified_number == null ? null : { number: r.last_verified_number, hash: r.last_verified_hash, at: r.last_verified_at },
      head_lag_blocks: r.head_lag_blocks, finalized_lag_blocks: r.finalized_lag_blocks,
      reorg_depth: { latest: r.reorg_depth_latest, max: r.reorg_depth_max },
      latency: JSON.parse(r.latency_json),
      errors: { total: r.errors_total, by_code: JSON.parse(r.error_by_code_json), rate: r.error_rate, requests: r.requests },
      divergence: { count: r.divergence_count, latest: r.divergence_latest_json ? JSON.parse(r.divergence_latest_json) : null },
      fallback: { state: r.fallback_state, last_switch_at: r.last_switch_at },
      probed_at: r.probed_at, probe_ok: r.probe_ok == null ? null : !!r.probe_ok,
    },
    day_max: { head_lag_blocks: r.max_head_lag_blocks, finalized_lag_blocks: r.max_finalized_lag_blocks, reorg_depth: r.reorg_depth_max, p95_ms: JSON.parse(r.max_p95_json) },
    observed_at: r.observed_at,
  });

  /** The newest day's row for an endpoint, in the recorder's metrics shape. */
  async function latest(endpointId) {
    return parse(await db.prepare(`SELECT * FROM ${HEALTH_TABLE} WHERE endpoint_id = ? ORDER BY day DESC LIMIT 1`).bind(endpointId).first());
  }

  /** Daily rows for an endpoint, oldest first, within [fromDay, toDay]. */
  async function history(endpointId, { fromDay = "0000-00-00", toDay = "9999-99-99" } = {}) {
    const r = await db.prepare(`SELECT * FROM ${HEALTH_TABLE} WHERE endpoint_id = ? AND day >= ? AND day <= ? ORDER BY day`)
      .bind(endpointId, fromDay, toDay).all();
    return (r.results || []).map(parse);
  }

  /**
   * Delete days older than the retention window. `retentionDays` has no
   * default: the duration is an open owner decision (#193).
   */
  async function prune({ retentionDays, now }) {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) throw new HealthStoreError("retention_days_required");
    const cutoff = dayOf(now - (retentionDays - 1) * 86_400_000);
    const r = await db.prepare(`DELETE FROM ${HEALTH_TABLE} WHERE day < ?`).bind(cutoff).run();
    return { deleted: r.meta?.changes ?? 0, kept_from: cutoff };
  }

  /** Rows held for one endpoint (the bounded-growth assertion). */
  async function footprint(endpointId) {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${HEALTH_TABLE} WHERE endpoint_id = ?`).bind(endpointId).first("n");
  }

  return { recordSnapshot, latest, history, prune, footprint };
}

const causeText = (e) => `${(e && e.message) || e} ${(e && e.cause && e.cause.message) || ""}`;
/** The table is not there: migration 0089 has not been applied. */
export const isMissingTable = (e) => new RegExp(`no such table: (?:main\\.)?${HEALTH_TABLE}`, "i").test(causeText(e));

/**
 * Take one snapshot of the recorder and store it. For a caller whose own work
 * must go on: it never throws and always says what happened.
 *   → { ok, written, attempts, refused: [{ index, code }], error }
 * A row the store refuses is left out and listed by its index; the others are
 * still written. `error` is null or one of:
 *   snapshot_failed  the snapshot could not be built
 *   table_missing    migration 0089 is not applied (not retried)
 *   write_refused    the schema refused a value (not retried)
 *   write_failed     every one of `attempts` tries failed
 * The database's message is not returned or logged.
 * NOT wired: no cron or route calls it.
 */
export async function recordHealthSnapshot({ recorder, endpoints, thresholdsFor, store, now, attempts = 3, backoffMs = 100, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const out = { ok: false, written: 0, attempts: 0, refused: [], error: null };
  const good = [];
  try {
    dayOf(now);
    adminHealthView(recorder, endpoints, thresholdsFor, now).forEach((row, index) => {
      try { snapshotColumns(row, now); good.push(row); }
      catch (e) { out.refused.push({ index, code: e instanceof HealthStoreError ? e.code : "row_invalid" }); }
    });
  } catch { return { ...out, error: "snapshot_failed" }; }
  const tries = Math.min(5, Math.max(1, Math.trunc(attempts) || 1));
  while (good.length && out.attempts < tries) {
    out.attempts++;
    try {
      out.written = (await store.recordSnapshot(good, now)).written;
      out.error = null;
      break;
    } catch (e) {
      out.error = isMissingTable(e) ? "table_missing" : /constraint/i.test(causeText(e)) ? "write_refused" : "write_failed";
      if (out.error !== "write_failed") break;
      if (out.attempts < tries) { try { await sleep(backoffMs * out.attempts); } catch { /* try again at once */ } }
    }
  }
  out.ok = !out.error && !out.refused.length;
  return out;
}
