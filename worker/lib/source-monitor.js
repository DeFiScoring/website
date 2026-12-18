// Read-only upstream feed monitor: probes and status aggregation (#201).
// Pure apart from the injected fetch. It reads upstreams and returns result
// rows. It imports nothing but the #194 credential-free locator
// (test/source-monitor.mjs checks the import list), so a monitor run cannot
// change product data. Persistence (`source_probe_results`), the admin
// health section, the cron entry and operator notification wiring are
// separate, coordinated changes (#200, #193, session 07's admin health).
//
// Four questions are kept apart, because they have different owners:
//   source state  is the upstream answering correctly? (this module's state)
//   rate limit    is it refusing *us* (our budget), not down? (rate-limited)
//   data status   is what it answers fresh, empty or stale? (data_status;
//                 a stale chain tip is not a source outage). Whether data
//                 is stale is decided only by the injected #146 freshness()
//                 (worker/lib/freshness.js); this module holds no budget.
//   licence       do we know the terms? (licence; unknown is reported,
//                 never an outage)
// Retries that recover are recorded (attempts) but are not failures.
//
// Contract: docs/data-contracts/source-monitor.md.

import { safeLocator } from "./evidence.js";

export const SOURCE_MONITOR_VERSION = "2";

export const SOURCE_STATE = Object.freeze({
  OK: "ok",
  DEGRADED: "degraded",
  RATE_LIMITED: "rate-limited",
  FAILING: "failing",
  MISCONFIGURED: "misconfigured",
  SCHEMA_DRIFT: "schema-drift",
  DIVERGING: "diverging",
  NOT_CONFIGURED: "not-configured",
  UNKNOWN: "unknown",
});

export const PROBE_ERROR = Object.freeze({
  TIMEOUT: "timeout",
  NETWORK: "network",
  HTTP: "http_error",
  RATE_LIMITED: "rate_limited",
  UPSTREAM: "upstream_error",
  MALFORMED: "malformed_body",
  SCHEMA: "schema_drift",
  WRONG_ANSWER: "wrong_answer",
  NOT_READ_ONLY: "not_read_only",
});

/**
 * The monitor only reads. GET and HEAD are allowed; POST only for a JSON-RPC
 * call (single or batch) whose every method is a known read. Anything else is
 * refused before a request is sent.
 */
export const READ_ONLY_RPC_METHODS = Object.freeze([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_getBalance", "eth_call", "eth_getLogs", "eth_getCode", "eth_getStorageAt", "eth_getTransactionCount",
]);

export function readOnlyProblem(request) {
  const method = String(request?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return request?.body == null ? null : "body_on_read";
  if (method !== "POST") return "method_not_allowed";
  let body = request.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return "post_not_json_rpc"; } }
  const calls = Array.isArray(body) ? body : [body];
  if (calls.length === 0 || calls.some((c) => !c || c.jsonrpc !== "2.0" || typeof c.method !== "string")) return "post_not_json_rpc";
  const bad = calls.find((c) => !READ_ONLY_RPC_METHODS.includes(c.method));
  return bad ? "rpc_method_not_read_only" : null;
}

export const DATA_STATUS = Object.freeze({
  OBSERVED: "observed",
  OBSERVED_ZERO: "observed_zero",
  STALE: "stale",
  NONE: "none",
});

// Errors a retry may cure. Schema drift, a wrong answer and a malformed body
// are deterministic, so retrying them only spends budget.
const RETRYABLE = new Set([PROBE_ERROR.TIMEOUT, PROBE_ERROR.NETWORK, PROBE_ERROR.RATE_LIMITED, PROBE_ERROR.HTTP]);

// Severity order used when several conditions hold for one source.
const SEVERITY = [
  SOURCE_STATE.UNKNOWN, SOURCE_STATE.FAILING, SOURCE_STATE.MISCONFIGURED, SOURCE_STATE.SCHEMA_DRIFT,
  SOURCE_STATE.RATE_LIMITED, SOURCE_STATE.DIVERGING, SOURCE_STATE.DEGRADED, SOURCE_STATE.OK,
];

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

function toMs(v, unit) {
  if (v == null) return null;
  if (unit === "hex_seconds") return typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) ? parseInt(v, 16) * 1000 : null;
  if (unit === "seconds") return Number.isFinite(Number(v)) ? Number(v) * 1000 : null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

async function attempt(fetchFn, probe, { clock, timeoutMs }) {
  const started = clock();
  const out = { latency_ms: null, http_status: null, error: null, drift: null, value: null, data_as_of: null, retry_after_s: null };
  let res;
  try {
    const init = { method: probe.request.method || "GET" };
    if (probe.request.body != null) init.body = typeof probe.request.body === "string" ? probe.request.body : JSON.stringify(probe.request.body);
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(timeoutMs);
    res = await fetchFn(probe.request.url, init);
  } catch (e) {
    const timeout = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ...out, latency_ms: clock() - started, error: timeout ? PROBE_ERROR.TIMEOUT : PROBE_ERROR.NETWORK };
  }
  out.latency_ms = clock() - started;
  out.http_status = res.status;
  const ra = res.headers && res.headers.get && res.headers.get("retry-after");
  if (ra != null && /^\d+$/.test(ra)) out.retry_after_s = Number(ra);
  let body;
  try { body = await res.json(); } catch {
    return { ...out, error: res.ok ? PROBE_ERROR.MALFORMED : res.status === 429 ? PROBE_ERROR.RATE_LIMITED : PROBE_ERROR.HTTP };
  }
  // A recognised error envelope (e.g. HTTP 200 with {"status":"0"}) is the
  // upstream saying no, not a changed schema: never report it as drift.
  const envl = probe.error_envelope;
  const enveloped = envl && getPath(body, envl.path) === envl.equals;
  const message = enveloped && envl.message_path ? String(getPath(body, envl.message_path) ?? "") : "";
  if (res.status === 429 || (enveloped && /rate.?limit/i.test(message))) return { ...out, error: PROBE_ERROR.RATE_LIMITED };
  if (!res.ok) return { ...out, error: PROBE_ERROR.HTTP };
  if (enveloped) return { ...out, error: PROBE_ERROR.UPSTREAM };
  const c = conformance(body, probe.shape);
  if (!c.ok) return { ...out, error: PROBE_ERROR.SCHEMA, drift: { missing: c.missing, wrong_type: c.wrong_type } };
  if (probe.expect_value && getPath(body, probe.expect_value.path) !== probe.expect_value.equals) {
    return { ...out, error: PROBE_ERROR.WRONG_ANSWER, drift: { expected: probe.expect_value.equals, got: getPath(body, probe.expect_value.path) ?? null } };
  }
  const raw = probe.value_path ? getPath(body, probe.value_path) : null;
  const value = raw == null ? null : Number(raw);
  out.value = Number.isFinite(value) ? value : null;
  if (probe.data_time) out.data_as_of = toMs(getPath(body, probe.data_time.path), probe.data_time.unit);
  return out;
}

/**
 * Run one probe, with up to `retries` further attempts for retryable errors.
 * probe: { source_id, probe_id, request: {url, method?, body?}, shape,
 *          value_path?, data_time?: { path, unit, dataset },
 *          error_envelope?: { path, equals, message_path? },
 *          expect_value?: { path, equals } }
 * clock: () => ms, injected so tests are deterministic. A retry never waits
 * on the wall clock; retry_after_s is recorded for the scheduler to honour.
 * Returns a result row. The request is recorded only as its credential-free
 * locator, never as a URL.
 */
export async function probeOnce(fetchFn, probe, { clock, timeoutMs = 10_000, retries = 0 }) {
  const startedAt = clock();
  const refused = readOnlyProblem(probe.request);
  if (refused) {
    return {
      source_id: probe.source_id, probe_id: probe.probe_id,
      request: safeLocator(String(probe.request.method || "GET").toUpperCase(), probe.request.url),
      at: new Date(startedAt).toISOString(), ok: false, attempts: 0,
      latency_ms: null, http_status: null, error: PROBE_ERROR.NOT_READ_ONLY, refused, drift: null, value: null, data_as_of: null, retry_after_s: null,
      freshness_dataset: probe.data_time?.dataset ?? null,
    };
  }
  let a, attempts = 0;
  do {
    attempts++;
    a = await attempt(fetchFn, probe, { clock, timeoutMs });
  } while (a.error && RETRYABLE.has(a.error) && attempts <= retries);
  return {
    source_id: probe.source_id, probe_id: probe.probe_id,
    request: safeLocator(probe.request.method || "GET", probe.request.url),
    at: new Date(startedAt).toISOString(),
    ok: a.error === null, attempts, ...a,
    freshness_dataset: probe.data_time?.dataset ?? null,
  };
}

/** Divergence in basis points between a primary and a corroborating value. */
export function divergenceBp(primary, corroborating) {
  if (!Number.isFinite(primary) || !Number.isFinite(corroborating) || primary === 0) return null;
  return Math.abs(corroborating - primary) / Math.abs(primary) * 10_000;
}

// freshness: the injected #146 freshness(dataset, asOf, now). Anything but
// "fresh" (stale, expired, unknown-age, invalid-age) is stale data. Without
// it, or without a registry dataset on the probe, no staleness is judged.
function dataStatus(last, nowMs, freshness) {
  if (!last || !last.ok) return DATA_STATUS.NONE;
  if (freshness && last.freshness_dataset && last.data_as_of != null) {
    const f = freshness(last.freshness_dataset, last.data_as_of, nowMs);
    if (f && f.freshness !== "fresh") return DATA_STATUS.STALE;
  }
  if (last.value === 0) return DATA_STATUS.OBSERVED_ZERO;
  return DATA_STATUS.OBSERVED;
}

/**
 * Aggregate stored results into one status per source.
 *   sources   [{ source_id, configured: bool, corroborated_by?: source_id, licence_class? }]
 *   results   result rows (any order), newest decides "latest"
 *   cfg       { now, monitorLastRunAt, intervalMs, failAfter (consecutive),
 *               degradedLatencyMs, divergenceTolBp, freshness? }
 * Returns rows { source_id, state, reasons[], last_success, last_failure,
 *   consecutive_failures, latest_latency_ms, latest_attempts, schema_drift,
 *   diverging, divergence_bp, divergence, data_status, data_age_ms, licence }.
 * `divergence` (when corroborated_by is set) names the compared sources, each
 * value with its observation time, and the gap between the two observations.
 * The monitor's own staleness wins: if it has not run within 2 intervals,
 * every configured source is `unknown`, never a stale `ok`.
 */
export function aggregate(sources, results, cfg) {
  const { now, monitorLastRunAt, intervalMs, failAfter = 3, degradedLatencyMs = 5_000, divergenceTolBp = 200, freshness = null } = cfg;
  const nowMs = Date.parse(now);
  const monitorStale = monitorLastRunAt == null || nowMs - Date.parse(monitorLastRunAt) > 2 * intervalMs;
  const bySource = new Map();
  for (const r of results) {
    if (!bySource.has(r.source_id)) bySource.set(r.source_id, []);
    bySource.get(r.source_id).push(r);
  }
  for (const list of bySource.values()) list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  // The latest ok value of a source together with when it was observed, so a
  // divergence row can say which two observations it compared (#201).
  const latestObservation = (id) => {
    const list = bySource.get(id) || [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].ok && list[i].value != null) return { value: list[i].value, observed_at: list[i].at };
    return { value: null, observed_at: null };
  };

  return sources.map((s) => {
    const list = bySource.get(s.source_id) || [];
    const licence = s.licence_class == null || s.licence_class === "" ? "unknown" : s.licence_class;
    const row = {
      source_id: s.source_id, state: SOURCE_STATE.OK, reasons: [],
      last_success: null, last_failure: null, consecutive_failures: 0,
      latest_latency_ms: null, latest_attempts: null, schema_drift: false, diverging: false, divergence_bp: null, divergence: null,
      data_status: DATA_STATUS.NONE, data_age_ms: null, licence,
    };
    // Licence is reported on every row and never changes the state.
    if (licence === "unknown") row.reasons.push("licence_unknown");
    if (!s.configured) return { ...row, state: SOURCE_STATE.NOT_CONFIGURED, reasons: ["not_configured", ...row.reasons] };
    if (monitorStale) return { ...row, state: SOURCE_STATE.UNKNOWN, reasons: ["monitor_not_run_recently", ...row.reasons] };
    if (!list.length) return { ...row, state: SOURCE_STATE.UNKNOWN, reasons: ["no_results", ...row.reasons] };

    for (const r of list) {
      if (r.ok) row.last_success = r.at; else row.last_failure = r.at;
    }
    for (let i = list.length - 1; i >= 0 && !list[i].ok; i--) row.consecutive_failures++;
    const last = list[list.length - 1];
    row.latest_latency_ms = last.latency_ms;
    row.latest_attempts = last.attempts ?? 1;
    row.schema_drift = last.error === PROBE_ERROR.SCHEMA;
    row.data_status = dataStatus(last, nowMs, freshness);
    row.data_age_ms = last.ok && last.data_as_of != null ? nowMs - last.data_as_of : null;

    // Consecutive failures that are all rate limits are our budget, not an outage.
    const run = list.slice(list.length - row.consecutive_failures);
    const allRateLimited = run.length > 0 && run.every((r) => r.error === PROBE_ERROR.RATE_LIMITED);

    const states = [];
    if (row.schema_drift) { states.push(SOURCE_STATE.SCHEMA_DRIFT); row.reasons.push(`schema_drift:${[...last.drift.missing, ...last.drift.wrong_type].join(",")}`); }
    else if (last.error === PROBE_ERROR.WRONG_ANSWER) { states.push(SOURCE_STATE.MISCONFIGURED); row.reasons.push(`wrong_answer:${last.drift.got}`); }
    else if (row.consecutive_failures >= failAfter) {
      states.push(allRateLimited ? SOURCE_STATE.RATE_LIMITED : SOURCE_STATE.FAILING);
      row.reasons.push(`consecutive_failures:${row.consecutive_failures}:${last.error}`);
    } else if (row.consecutive_failures > 0) { states.push(SOURCE_STATE.DEGRADED); row.reasons.push(`intermittent:${last.error}`); }
    if (last.ok && last.latency_ms > degradedLatencyMs) { states.push(SOURCE_STATE.DEGRADED); row.reasons.push(`slow:${last.latency_ms}ms`); }
    if (last.ok && row.latest_attempts > 1) row.reasons.push(`recovered_after_retry:${row.latest_attempts}`);
    if (row.data_status === DATA_STATUS.STALE) row.reasons.push(`data_stale:${Math.round(row.data_age_ms / 1000)}s`);
    if (s.corroborated_by) {
      const primary = latestObservation(s.source_id), corroborating = latestObservation(s.corroborated_by);
      const bp = divergenceBp(primary.value, corroborating.value);
      // Record what was compared: both source ids, both values and when each
      // was observed, and the gap between the two observations. A large gap
      // is reported, never silently treated as a like-for-like comparison.
      const skew = primary.observed_at && corroborating.observed_at
        ? Math.abs(Date.parse(primary.observed_at) - Date.parse(corroborating.observed_at)) : null;
      row.divergence = {
        compared_sources: [s.source_id, s.corroborated_by],
        primary: { source_id: s.source_id, ...primary },
        corroborating: { source_id: s.corroborated_by, ...corroborating },
        observation_skew_ms: skew,
        evaluated_at: now,
      };
      if (skew != null && skew > intervalMs) row.reasons.push(`divergence_observation_skew:${Math.round(skew / 1000)}s`);
      row.divergence_bp = bp == null ? null : Math.round(bp);
      if (bp != null && bp > divergenceTolBp) { row.diverging = true; states.push(SOURCE_STATE.DIVERGING); row.reasons.push(`divergence_bp:${Math.round(bp)}>${divergenceTolBp}`); }
    }
    row.state = states.sort((a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b))[0] || SOURCE_STATE.OK;
    return row;
  });
}

// Owner and recovery action for every state that opens an operator
// incident (#201). The owner is the source-monitoring issue; each action is
// what the owner does first. An incident notice always carries both.
export const SOURCE_MONITOR_OWNER = "#201";
export const SOURCE_RECOVERY = Object.freeze({
  [SOURCE_STATE.FAILING]: "Check the upstream's status page and the probe's last error; if it is down, keep the last published value marked stale and leave publication to the freshness budget.",
  [SOURCE_STATE.RATE_LIMITED]: "Our request budget is exhausted: lower the probe rate or interval for this source (probeRequestsPerDay); do not report it as an upstream outage.",
  [SOURCE_STATE.MISCONFIGURED]: "The probe got a wrong answer: check the configured URL, key and value path for this source against its contract.",
  [SOURCE_STATE.SCHEMA_DRIFT]: "The response shape changed: compare the drifted fields with the adapter, update the adapter through review, and hold values from this source until then.",
  [SOURCE_STATE.DIVERGING]: "Compare the two recorded observations (row.divergence); check which source is wrong before choosing one; never average them to hide the gap.",
  [SOURCE_STATE.UNKNOWN]: "The monitor has not run or has no results: check the monitor's cron and its result store before reading any source as healthy.",
});

const ALERTING = new Set([
  SOURCE_STATE.FAILING, SOURCE_STATE.RATE_LIMITED, SOURCE_STATE.MISCONFIGURED,
  SOURCE_STATE.SCHEMA_DRIFT, SOURCE_STATE.DIVERGING, SOURCE_STATE.UNKNOWN,
]);

/**
 * Operator notification, once per incident. incidents: { [source_id]: { opened_at, state } }
 * (persisted by the caller). Returns { incidents, notify: [{ source_id, kind: "opened"|"resolved", state,
 * owner_issue, recovery_action }] } (recovery_action is null on "resolved").
 * A source staying in an alerting state does not notify again; a change
 * between alerting states (failing -> schema-drift) updates the incident
 * without a new notification. A sustained rate limit opens an incident
 * labelled rate-limited (our budget), never failing (their outage).
 * degraded, stale data and an unknown licence never open one.
 */
export function incidentUpdates(prevIncidents, rows, { now }) {
  const incidents = { ...prevIncidents };
  const notify = [];
  for (const r of rows) {
    const open = incidents[r.source_id];
    const alerting = ALERTING.has(r.state);
    if (alerting && !open) {
      incidents[r.source_id] = { opened_at: now, state: r.state };
      notify.push({ source_id: r.source_id, kind: "opened", state: r.state, owner_issue: SOURCE_MONITOR_OWNER, recovery_action: SOURCE_RECOVERY[r.state] });
    } else if (alerting && open) {
      incidents[r.source_id] = { ...open, state: r.state };
    } else if (!alerting && open) {
      delete incidents[r.source_id];
      notify.push({ source_id: r.source_id, kind: "resolved", state: r.state, owner_issue: SOURCE_MONITOR_OWNER, recovery_action: null });
    }
  }
  return { incidents, notify };
}

/**
 * Probe volume per source per day for a probe plan, to check against each
 * source's rate budget. plan: [{ source_id, probes, interval_ms, max_attempts? }].
 * The worst case counts every retry.
 */
export function probeRequestsPerDay(plan) {
  const out = {};
  for (const p of plan) out[p.source_id] = (out[p.source_id] || 0) + Math.ceil(86_400_000 / p.interval_ms) * p.probes * (p.max_attempts || 1);
  return out;
}
