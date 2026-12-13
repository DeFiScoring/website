// Operating metrics: definitions and offline computation from recorded
// fixtures (#247). Definitions: docs/validation/operating-metrics.md.
//
// Pure. Instrumentation, storage and the admin read route are separate,
// coordinated changes to shared worker files; this module fixes what each
// number means so instrumentation can be tested against it. No target number
// lives here: targets are proposed only after a baseline period (#247).

// Closed shape of a stored request measurement. No wallet, address, user, IP
// or account field may exist (acceptance: no personal data in stored series).
export const REQUEST_FIELDS = Object.freeze([
  "request_id", "endpoint", "class", "dataset", "served_at", "observed_at", "ingested_at", "http_status", "data_state",
]);
export const DATA_STATES = Object.freeze(["fresh", "stale", "partial", "failed"]);
export const MEASURE_STATES = Object.freeze([
  "not_yet_measured", "baseline_in_progress", "baseline_complete", "target_proposed", "target_approved", "breached", "measurement_gap",
]);

export function validateRequestRecord(r) {
  const extra = Object.keys(r).filter((k) => !REQUEST_FIELDS.includes(k));
  if (extra.length) return { ok: false, reason: "unknown_fields", fields: extra };
  if (r.data_state != null && !DATA_STATES.includes(r.data_state)) return { ok: false, reason: "bad_data_state" };
  return { ok: true };
}

/** Nearest-rank percentile (deterministic, no interpolation). */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const k = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[k - 1];
}
function dist(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  return { n: s.length, median: percentile(s, 50), p90: percentile(s, 90), p99: percentile(s, 99), max: s.length ? s[s.length - 1] : null };
}

/**
 * Realized data latency per (class, dataset), in seconds, as distributions:
 *   serve_latency  = served_at  - observed_at
 *   ingest_latency = ingested_at - observed_at
 * A record without observed_at (or the needed time) is a measurement gap:
 * excluded from the distribution and counted, never treated as zero.
 */
export function latencyByClass(records) {
  const groups = new Map();
  for (const r of records) {
    const k = `${r.class}|${r.dataset}`;
    if (!groups.has(k)) groups.set(k, { class: r.class, dataset: r.dataset, serve: [], ingest: [], gaps: 0 });
    const g = groups.get(k);
    if (!r.observed_at || !r.served_at) { g.gaps++; continue; }
    const obs = Date.parse(r.observed_at);
    g.serve.push((Date.parse(r.served_at) - obs) / 1000);
    if (r.ingested_at) g.ingest.push((Date.parse(r.ingested_at) - obs) / 1000);
  }
  return [...groups.values()]
    .sort((a, b) => (a.class + a.dataset < b.class + b.dataset ? -1 : 1))
    .map((g) => ({ class: g.class, dataset: g.dataset, serve_latency_s: dist(g.serve), ingest_latency_s: dist(g.ingest), measurement_gaps: g.gaps }));
}

/**
 * Per endpoint:
 *   availability          = 2xx / measured requests
 *   complete_fresh_share  = (2xx and data_state "fresh") / measured requests
 *   degraded              = 2xx served with stale, partial or failed data
 * A record with no http_status is a measurement gap: excluded, counted.
 */
export function availabilityByEndpoint(records) {
  const groups = new Map();
  for (const r of records) {
    if (!groups.has(r.endpoint)) groups.set(r.endpoint, { endpoint: r.endpoint, measured: 0, ok: 0, fresh: 0, degraded: { stale: 0, partial: 0, failed: 0 }, errors: 0, gaps: 0 });
    const g = groups.get(r.endpoint);
    if (r.http_status == null) { g.gaps++; continue; }
    g.measured++;
    if (r.http_status >= 200 && r.http_status < 300) {
      g.ok++;
      if (r.data_state === "fresh") g.fresh++;
      else if (r.data_state in g.degraded) g.degraded[r.data_state]++;
      else g.degraded.failed++; // a 2xx with no stated data state is not counted as fresh
    } else g.errors++;
  }
  return [...groups.values()].sort((a, b) => (a.endpoint < b.endpoint ? -1 : 1)).map((g) => ({
    endpoint: g.endpoint,
    measured: g.measured,
    availability: g.measured ? ratio(BigInt(g.ok), BigInt(g.measured), 4) : null,
    complete_fresh_share: g.measured ? ratio(BigInt(g.fresh), BigInt(g.measured), 4) : null,
    counts: { ok: g.ok, fresh: g.fresh, degraded: g.degraded, errors: g.errors },
    measurement_gaps: g.gaps,
  }));
}

// ── cost per 1,000 scored assets (exact decimals) ─────────────────────────────
const SCALE = 18n;
const ONE = 10n ** SCALE;
function dec(s) {
  if (typeof s !== "string" || !/^(0|[1-9]\d*)(\.\d+)?$/.test(s)) throw new TypeError("expected a decimal string, got " + JSON.stringify(s));
  const [i, f = ""] = s.split(".");
  if (f.length > Number(SCALE)) throw new TypeError("too many decimals");
  return BigInt(i) * ONE + BigInt((f + "0".repeat(Number(SCALE))).slice(0, Number(SCALE)));
}
function fmt(v, dp) {
  const f = 10n ** (SCALE - BigInt(dp));
  const q = (v * 2n + f) / (2n * f); // half-up
  const s = q.toString().padStart(dp + 1, "0");
  return dp ? `${s.slice(0, -dp)}.${s.slice(-dp)}` : s;
}
export function ratio(num, den, dp = 6) {
  if (den === 0n) return null;
  return fmt((num * ONE) / den, dp);
}

/**
 * Cost of one scoring run per 1,000 scored subjects, by component.
 *   run    { scored_subjects, usage: { component: "<quantity>" } }
 *   prices { source, captured_at, unit_prices: { component: { price_usd: "<dec>", per: "<dec units>" } } }
 * Prices must name their source (billing export or published pricing) and
 * capture date. A used component without a price makes the total null and the
 * status "incomplete"; nothing is silently priced at zero.
 */
export function costPerThousand(run, prices, { dp = 6 } = {}) {
  if (!prices || !prices.source || !prices.captured_at) return { status: "refused", reason: "prices_without_source_or_date" };
  if (!(Number.isInteger(run.scored_subjects) && run.scored_subjects > 0)) return { status: "refused", reason: "no_scored_subjects" };
  const components = [];
  let total = 0n;
  let missing = 0;
  for (const [name, qty] of Object.entries(run.usage).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const p = prices.unit_prices[name];
    if (!p) { components.push({ component: name, quantity: qty, status: "price_missing" }); missing++; continue; }
    const cost = (dec(qty) * dec(p.price_usd)) / dec(p.per);
    total += cost;
    components.push({ component: name, quantity: qty, unit_price_usd: p.price_usd, per: p.per, cost_usd: fmt(cost, dp), per_1000_usd: fmt((cost * 1000n) / BigInt(run.scored_subjects), dp) });
  }
  const base = { prices_source: prices.source, prices_captured_at: prices.captured_at, scored_subjects: run.scored_subjects, components };
  if (missing) return { ...base, status: "incomplete", total_usd: null, per_1000_usd: null };
  return { ...base, status: "complete", total_usd: fmt(total, dp), per_1000_usd: fmt((total * 1000n) / BigInt(run.scored_subjects), dp) };
}

// ── analyst task time ─────────────────────────────────────────────────────────

/**
 * protocol { written_at, tasks: [id], participant_profile, sample_size, success_criteria }
 * sessions [{ task, started_at, seconds, success }]  (no names, no identifiers)
 * The protocol must be written before the first session. Results always carry
 * n; a task below the planned sample is "baseline_in_progress".
 */
export function taskTime(protocol, sessions) {
  const first = sessions.reduce((m, s) => (m === null || s.started_at < m ? s.started_at : m), null);
  if (!protocol || !protocol.written_at || (first && protocol.written_at >= first)) return { status: "refused", reason: "protocol_not_written_before_first_session" };
  const unknown = sessions.filter((s) => !protocol.tasks.includes(s.task)).length;
  const tasks = protocol.tasks.map((task) => {
    const all = sessions.filter((s) => s.task === task);
    const ok = all.filter((s) => s.success).map((s) => s.seconds).sort((a, b) => a - b);
    return {
      task, n: all.length, succeeded: ok.length,
      success_share: all.length ? ratio(BigInt(ok.length), BigInt(all.length), 4) : null,
      median_s: percentile(ok, 50), p90_s: percentile(ok, 90),
      status: all.length >= protocol.sample_size ? "baseline_complete" : "baseline_in_progress",
    };
  });
  return { status: "ok", protocol_written_at: protocol.written_at, sample_size_planned: protocol.sample_size, participant_profile: protocol.participant_profile, tasks, sessions_outside_protocol: unknown };
}

// ── no numeric target without a baseline ──────────────────────────────────────
// A numeric service target (uptime/availability %, SLO/SLA figure, freshness
// or latency promise) must carry a link to the baseline report it was set
// from: [baseline: bl_<id>]. Existing unlinked targets are listed as findings.
const TARGET = [
  /\b\d{2,3}(?:\.\d+)?\s?%\s*(?:uptime|availability|available)\b/i,
  /\b(?:uptime|availability|SLO|SLA)\b[^.\n|]{0,40}?\b\d{2,3}(?:\.\d+)?\s?%/i,
  /\b(?:uptime|availability|SLO|SLA)\s+(?:target|objective)\b[^.\n]{0,40}\d/i,
  /\b(?:fresh(?:ness)?|updated?|latency|p\d{2})\b[^.\n|]{0,30}\b(?:within|under|below|<)\s*\d+\s*(?:ms|s|sec|seconds?|min|minutes?|h|hours?)\b/i,
];
const BASELINE_LINK = /\[baseline:\s*bl_[a-z0-9_-]+\]/i;

export function scanTargets(text, { file = "<text>" } = {}) {
  const hits = [];
  text.split("\n").forEach((line, i) => {
    if (BASELINE_LINK.test(line)) return;
    for (const re of TARGET) {
      const m = line.match(re);
      if (m) { hits.push({ file, line: i + 1, text: m[0] }); break; }
    }
  });
  return hits;
}
