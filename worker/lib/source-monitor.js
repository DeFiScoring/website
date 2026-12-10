// Read-only upstream feed monitor: probes and status aggregation (#201).
// Pure apart from the injected fetch. It reads upstreams and returns result
// rows; it imports no observation, cohort, score or alert writer
// (test/source-monitor.mjs checks the import list), so a monitor run cannot
// change product data. Persistence (`source_probe_results`), the admin
// health section, the cron entry and operator notification wiring are
// separate, coordinated changes (#200, #193, session 07's admin health).
//
// Contract: docs/data-contracts/source-monitor.md.

import { requestIdentity, identityKey } from "./request-identity.js";

export const SOURCE_MONITOR_VERSION = "1";

export const SOURCE_STATE = Object.freeze({
  OK: "ok",
  DEGRADED: "degraded",
  FAILING: "failing",
  SCHEMA_DRIFT: "schema-drift",
  DIVERGING: "diverging",
  NOT_CONFIGURED: "not-configured",
  UNKNOWN: "unknown",
});

export const PROBE_ERROR = Object.freeze({
  TIMEOUT: "timeout",
  NETWORK: "network",
  HTTP: "http_error",
  MALFORMED: "malformed_body",
  SCHEMA: "schema_drift",
});

// Severity order used when several conditions hold for one source.
const SEVERITY = [SOURCE_STATE.UNKNOWN, SOURCE_STATE.FAILING, SOURCE_STATE.SCHEMA_DRIFT, SOURCE_STATE.DIVERGING, SOURCE_STATE.DEGRADED, SOURCE_STATE.OK];

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function getPath(obj, p) {
  return p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/**
 * Schema conformance against a recorded shape: { "field.path": "string"|"number"|… }.
 * Returns { ok, missing: [], wrong_type: [] }. Extra fields are not drift.
 */
export function conformance(body, shape) {
  const missing = [], wrong_type = [];
  for (const [p, t] of Object.entries(shape || {})) {
    const v = getPath(body, p);
    if (v === undefined) missing.push(p);
    else if (typeOf(v) !== t) wrong_type.push(p);
  }
  return { ok: missing.length === 0 && wrong_type.length === 0, missing, wrong_type };
}

/**
 * Run one probe. probe: { source_id, probe_id, request: {url, method?, body?},
 * shape, value_path? }. clock: () => ms (injected so tests are deterministic).
 * Returns a result row; the request is recorded only as its credential-free
 * identity, never as a URL.
 */
export async function probeOnce(fetchFn, probe, { clock, timeoutMs = 10_000 }) {
  const started = clock();
  const base = {
    source_id: probe.source_id, probe_id: probe.probe_id,
    request: identityKey(requestIdentity(probe.request)),
    at: new Date(started).toISOString(),
  };
  let res;
  try {
    const init = { method: probe.request.method || "GET" };
    if (probe.request.body != null) init.body = typeof probe.request.body === "string" ? probe.request.body : JSON.stringify(probe.request.body);
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(timeoutMs);
    res = await fetchFn(probe.request.url, init);
  } catch (e) {
    const timeout = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ...base, ok: false, latency_ms: clock() - started, http_status: null, error: timeout ? PROBE_ERROR.TIMEOUT : PROBE_ERROR.NETWORK, value: null, drift: null };
  }
  const latency_ms = clock() - started;
  if (!res.ok) return { ...base, ok: false, latency_ms, http_status: res.status, error: PROBE_ERROR.HTTP, value: null, drift: null };
  let body;
  try { body = await res.json(); } catch {
    return { ...base, ok: false, latency_ms, http_status: res.status, error: PROBE_ERROR.MALFORMED, value: null, drift: null };
  }
  const c = conformance(body, probe.shape);
  const raw = probe.value_path ? getPath(body, probe.value_path) : null;
  const value = raw == null ? null : Number(raw);
  return {
    ...base, ok: c.ok, latency_ms, http_status: res.status,
    error: c.ok ? null : PROBE_ERROR.SCHEMA,
    drift: c.ok ? null : { missing: c.missing, wrong_type: c.wrong_type },
    value: Number.isFinite(value) ? value : null,
  };
}

/** Divergence in basis points between a primary and a corroborating value. */
export function divergenceBp(primary, corroborating) {
  if (!Number.isFinite(primary) || !Number.isFinite(corroborating) || primary === 0) return null;
  return Math.abs(corroborating - primary) / Math.abs(primary) * 10_000;
}

/**
 * Aggregate stored results into one status per source.
 *   sources   [{ source_id, configured: bool, corroborated_by?: source_id }]
 *   results   result rows (any order), newest decides "latest"
 *   cfg       { now, monitorLastRunAt, intervalMs, failAfter (consecutive),
 *               degradedLatencyMs, divergenceTolBp }
 * Returns rows { source_id, state, reasons[], last_success, last_failure,
 *   consecutive_failures, latest_latency_ms, schema_drift, diverging, divergence_bp }.
 * The monitor's own staleness wins: if it has not run within 2 intervals,
 * every configured source is `unknown`, never a stale `ok`.
 */
export function aggregate(sources, results, cfg) {
  const { now, monitorLastRunAt, intervalMs, failAfter = 3, degradedLatencyMs = 5_000, divergenceTolBp = 200 } = cfg;
  const monitorStale = monitorLastRunAt == null || Date.parse(now) - Date.parse(monitorLastRunAt) > 2 * intervalMs;
  const bySource = new Map();
  for (const r of results) {
    if (!bySource.has(r.source_id)) bySource.set(r.source_id, []);
    bySource.get(r.source_id).push(r);
  }
  for (const list of bySource.values()) list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const latestValue = (id) => {
    const list = bySource.get(id) || [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].ok && list[i].value != null) return list[i].value;
    return null;
  };

  return sources.map((s) => {
    const list = bySource.get(s.source_id) || [];
    const row = {
      source_id: s.source_id, state: SOURCE_STATE.OK, reasons: [],
      last_success: null, last_failure: null, consecutive_failures: 0,
      latest_latency_ms: null, schema_drift: false, diverging: false, divergence_bp: null,
    };
    if (!s.configured) return { ...row, state: SOURCE_STATE.NOT_CONFIGURED, reasons: ["not_configured"] };
    if (monitorStale) return { ...row, state: SOURCE_STATE.UNKNOWN, reasons: ["monitor_not_run_recently"] };
    if (!list.length) return { ...row, state: SOURCE_STATE.UNKNOWN, reasons: ["no_results"] };

    for (const r of list) {
      if (r.ok) row.last_success = r.at; else row.last_failure = r.at;
    }
    for (let i = list.length - 1; i >= 0 && !list[i].ok; i--) row.consecutive_failures++;
    const last = list[list.length - 1];
    row.latest_latency_ms = last.latency_ms;
    row.schema_drift = last.error === PROBE_ERROR.SCHEMA;

    const states = [];
    if (row.schema_drift) { states.push(SOURCE_STATE.SCHEMA_DRIFT); row.reasons.push(`schema_drift:${[...last.drift.missing, ...last.drift.wrong_type].join(",")}`); }
    else if (row.consecutive_failures >= failAfter) { states.push(SOURCE_STATE.FAILING); row.reasons.push(`consecutive_failures:${row.consecutive_failures}:${last.error}`); }
    else if (row.consecutive_failures > 0) { states.push(SOURCE_STATE.DEGRADED); row.reasons.push(`intermittent:${last.error}`); }
    if (last.ok && last.latency_ms > degradedLatencyMs) { states.push(SOURCE_STATE.DEGRADED); row.reasons.push(`slow:${last.latency_ms}ms`); }
    if (s.corroborated_by) {
      const bp = divergenceBp(latestValue(s.source_id), latestValue(s.corroborated_by));
      row.divergence_bp = bp == null ? null : Math.round(bp);
      if (bp != null && bp > divergenceTolBp) { row.diverging = true; states.push(SOURCE_STATE.DIVERGING); row.reasons.push(`divergence_bp:${Math.round(bp)}>${divergenceTolBp}`); }
    }
    row.state = states.sort((a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b))[0] || SOURCE_STATE.OK;
    return row;
  });
}

const ALERTING = new Set([SOURCE_STATE.FAILING, SOURCE_STATE.SCHEMA_DRIFT, SOURCE_STATE.DIVERGING, SOURCE_STATE.UNKNOWN]);

/**
 * Operator notification, once per incident. incidents: { [source_id]: { opened_at, state } }
 * (persisted by the caller). Returns { incidents, notify: [{ source_id, kind: "opened"|"resolved", state }] }.
 * A source staying in an alerting state does not notify again; a change
 * between alerting states (failing -> schema-drift) updates the incident
 * without a new notification.
 */
export function incidentUpdates(prevIncidents, rows, { now }) {
  const incidents = { ...prevIncidents };
  const notify = [];
  for (const r of rows) {
    const open = incidents[r.source_id];
    const alerting = ALERTING.has(r.state) && r.state !== SOURCE_STATE.NOT_CONFIGURED;
    if (alerting && !open) {
      incidents[r.source_id] = { opened_at: now, state: r.state };
      notify.push({ source_id: r.source_id, kind: "opened", state: r.state });
    } else if (alerting && open) {
      incidents[r.source_id] = { ...open, state: r.state };
    } else if (!alerting && open) {
      delete incidents[r.source_id];
      notify.push({ source_id: r.source_id, kind: "resolved", state: r.state });
    }
  }
  return { incidents, notify };
}

/**
 * Probe volume per source per day for a probe plan, to check against each
 * source's rate budget. plan: [{ source_id, probes, interval_ms }].
 */
export function probeRequestsPerDay(plan) {
  const out = {};
  for (const p of plan) out[p.source_id] = (out[p.source_id] || 0) + Math.ceil(86_400_000 / p.interval_ms) * p.probes;
  return out;
}
