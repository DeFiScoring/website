// worker/lib/chain/health-view.js
// ----------------------------------------------------------------------------
// Stored endpoint health as the admin node routes serve it (#209 §4).
// Contract: docs/data-contracts/endpoint-health.md. Read-only.
//
//   await storedHealthView(env.HEALTH_DB, { endpointId, now })
//   → { status, probe_interval_ms, rows: [{ endpoint_id, health, reasons, age_ms, metrics }] }
//
// status: "ok"           at least one endpoint has a stored row
//         "not_recorded" the table is there and holds nothing for them
//         "unavailable"  the table is missing or the read failed; rows is empty
//
// It never throws: health is extra to the routes that carry it. A row is
// `unknown` when nothing is stored, when the last probe is older than the probe
// interval, or when the row cannot be read. An unknown row carries only the
// last verified block and the probe time, both dated: an old lag or error rate
// would read as a current one.
//
// Everything is copied by name through closed sets and shape checks, so a value
// that does not belong in a column is dropped, not served.
// ----------------------------------------------------------------------------

import { DEFAULTS, FALLBACK_STATES, HEALTH_STATES, LATENCY_CLASSES, REASON_CODES } from "./health.js";
import { HEALTH_TABLE, dayOf, isBlockHash, isMissingTable, isRegistryId } from "./health-store-d1.js";
import { ERROR_CODES } from "./interface.js";

const DETAILS = new Set([...ERROR_CODES, ...LATENCY_CLASSES]);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const measure = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function reason(text) {
  const [code, detail] = String(text).split(":");
  if (!REASON_CODES.includes(code)) return "other";
  return DETAILS.has(detail) ? `${code}:${detail}` : code;
}
function object(text) {
  const v = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TypeError("not an object");
  return v;
}

function currentMetrics(r) {
  const latency = object(r.latency_json), byCode = object(r.error_by_code_json);
  const d = r.divergence_latest_json == null ? null : object(r.divergence_latest_json);
  return {
    head_lag_blocks: count(r.head_lag_blocks), finalized_lag_blocks: count(r.finalized_lag_blocks),
    reorg_depth: { latest: count(r.reorg_depth_latest), max: count(r.reorg_depth_max) },
    latency: Object.fromEntries(LATENCY_CLASSES.filter((c) => Object.hasOwn(latency, c)).map((c) => [c, { p95_ms: measure(latency[c]?.p95_ms), samples: count(latency[c]?.samples) }])),
    errors: {
      total: count(r.errors_total), requests: count(r.requests), rate: measure(r.error_rate),
      by_code: Object.fromEntries(ERROR_CODES.filter((c) => Object.hasOwn(byCode, c)).map((c) => [c, count(byCode[c])])),
    },
    divergence: {
      count: count(r.divergence_count),
      latest: d && {
        block: count(d.block), at: count(d.at),
        endpoint_hash: isBlockHash(d.endpoint_hash) ? d.endpoint_hash : null, reference_hash: isBlockHash(d.reference_hash) ? d.reference_hash : null,
        reference_endpoint: isRegistryId(d.reference_endpoint) ? d.reference_endpoint : null,
      },
    },
    fallback: { state: FALLBACK_STATES.includes(r.fallback_state) ? r.fallback_state : null, last_switch_at: count(r.last_switch_at) },
  };
}

/** One stored row (or none) as served at `now`. Pure. */
export function servedHealth(endpointId, r, now, probeIntervalMs = DEFAULTS.probeIntervalMs) {
  const unknown = (why, metrics = null, age = null) => ({ endpoint_id: endpointId, health: "unknown", reasons: [why], age_ms: age, metrics });
  if (!r || r.observed_at == null) return unknown("not_recorded");
  try {
    const probedAt = count(r.probed_at), number = count(r.last_verified_number);
    const dated = {
      last_verified: number == null ? null : { number, hash: isBlockHash(r.last_verified_hash) ? r.last_verified_hash : null, at: count(r.last_verified_at) },
      probed_at: probedAt, probe_ok: r.probe_ok === 1 ? true : r.probe_ok === 0 ? false : null,
    };
    const age = probedAt == null ? null : now - probedAt;
    // A probe dated ahead of the clock is no more a current one than an old one.
    if (age == null || Math.abs(age) > probeIntervalMs) return unknown("stale_or_never_probed", dated, age != null && age >= 0 ? age : null);
    const reasons = JSON.parse(r.reasons_json);
    if (!Array.isArray(reasons) || !HEALTH_STATES.includes(r.health)) throw new TypeError("malformed row");
    // The recorder never calls a source healthy without a probe that worked.
    if (r.health === "healthy" && (dated.probe_ok !== true || reasons.length)) throw new TypeError("contradictory row");
    const metrics = currentMetrics(r);
    if (r.health === "unknown") return unknown(reasons.length ? reason(reasons[0]) : "stale_or_never_probed", dated, Math.max(0, age));
    return { endpoint_id: endpointId, health: r.health, reasons: [...new Set(reasons.map(reason))], age_ms: Math.max(0, age), metrics: { ...dated, ...metrics } };
  } catch { return unknown("record_unreadable"); }
}

/** Health of every registered endpoint, or of `endpointId` only. Never throws. */
export async function storedHealthView(db, { endpointId = null, now = Date.now(), probeIntervalMs = DEFAULTS.probeIntervalMs } = {}) {
  try {
    // Two key lookups per endpoint, whatever number of days is stored. A row for
    // a day that has not come yet is not read.
    const sql = `SELECT e.id AS registry_id, h.* FROM provider_endpoints e LEFT JOIN ${HEALTH_TABLE} h ON h.endpoint_id = e.id
      AND h.day = (SELECT MAX(d.day) FROM ${HEALTH_TABLE} d WHERE d.endpoint_id = e.id AND d.day <= ?1)
      ${endpointId == null ? "" : "WHERE e.id = ?2"} ORDER BY e.chain_id, e.priority, e.id`;
    const found = (await db.prepare(sql).bind(dayOf(now), ...(endpointId == null ? [] : [endpointId])).all()).results || [];
    const rows = found.map((r) => servedHealth(r.registry_id, r, now, probeIntervalMs));
    return { status: found.some((r) => r.observed_at != null) ? "ok" : "not_recorded", probe_interval_ms: probeIntervalMs, rows };
  } catch (e) {
    // The database's text is not logged. A table not migrated yet is expected.
    if (!isMissingTable(e)) console.warn("[endpoint-health] stored health could not be read");
    return { status: "unavailable", probe_interval_ms: probeIntervalMs, rows: [] };
  }
}
