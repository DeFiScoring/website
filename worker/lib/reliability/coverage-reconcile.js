// worker/lib/reliability/coverage-reconcile.js — Reliability E1 (#753).
// ----------------------------------------------------------------------------
// Reconcile *scheduled* coverage against *real service outcomes* when telemetry
// is incomplete. The governing rule: missing telemetry must never improve the
// reported service level. Every counter is derived from a versioned eligibility
// set plus observed outcomes; a request that was never eligible contributes
// nothing, and duplicated instrumentation never inflates a total.
//
// Pure functions only — no I/O, no clock other than the injected `now`. The
// suites drive this with synthetic request/telemetry streams and compare the
// result against an independent oracle.
// ----------------------------------------------------------------------------

export const COVERAGE_RECONCILE_VERSION = "1.1.0";

// Why a synthetic request was excluded from the eligible set.
export const EXCLUSION = Object.freeze({
  SYNTHETIC_CHECK: "synthetic_check",       // a probe, not a user
  UNSUPPORTED: "unsupported_request",       // route/method we do not serve
  DELIBERATE_SKIP: "deliberate_skip",       // asset intentionally not scored
  DUPLICATE: "duplicate_instrumentation",   // same logical request counted twice
});

// A service outcome for one eligible logical request.
export const OUTCOME = Object.freeze({
  GOOD: "good",
  BAD: "bad",
  WITHHELD: "withheld",   // valid withholding (e.g. all-real:false row, #590)
  EXCLUDED: "excluded",
});

/**
 * Deduplicate a raw request/telemetry stream into one logical request per
 * logical id, then classify each as eligible or excluded.
 *
 * @param {Array<{logical_id, is_synthetic?, unsupported?, deliberately_skipped?, duplicated?}>} stream
 * Copies of one request that report different outcomes give an unknown outcome
 * (`outcome_conflict`), whichever came first.
 *
 * @returns {{requests: Map<string, object>, excluded: Map<string, string>}}
 *   requests: logical_id -> first-seen record (eligible). excluded: logical_id -> reason.
 */
export function dedupeEligibility(stream) {
  const requests = new Map();
  const excluded = new Map();
  const seen = new Set();
  for (const r of stream) {
    const id = r.logical_id;
    if (seen.has(id)) {
      const first = requests.get(id);
      if (first && r.outcome !== first.outcome) requests.set(id, { ...first, outcome_conflict: true });
      excluded.set(id, EXCLUSION.DUPLICATE);
      continue;
    }
    seen.add(id);
    if (r.is_synthetic) { excluded.set(id, EXCLUSION.SYNTHETIC_CHECK); continue; }
    if (r.unsupported) { excluded.set(id, EXCLUSION.UNSUPPORTED); continue; }
    if (r.deliberately_skipped) { excluded.set(id, EXCLUSION.DELIBERATE_SKIP); continue; }
    requests.set(id, r);
  }
  return { requests, excluded };
}

/**
 * Reconcile eligible/good/bad/withheld/excluded totals.
 *
 * Duplicated instrumentation cannot inflate counts because eligibility is a
 * set keyed by logical id. Empty eligibility yields `empty: true` and no
 * rates — never "100% of nothing".
 *
 * @param {Map<string, object>} eligible   logical_id -> request record
 * @param {(rec) => "good"|"bad"|"withheld"} outcomeOf  classifier for an eligible request
 */
export function reconcile(eligible, outcomeOf) {
  const counts = { eligible: 0, good: 0, bad: 0, withheld: 0 };
  if (eligible.size === 0) return { ...counts, empty: true, data: false, unknown: 0 };
  let unknown = 0;
  for (const rec of eligible.values()) {
    const o = rec.outcome_conflict ? null : outcomeOf(rec);
    counts.eligible++;
    if (o === OUTCOME.GOOD) counts.good++;
    else if (o === OUTCOME.WITHHELD) counts.withheld++;
    else { counts.bad++; if (o !== OUTCOME.BAD) unknown++; }   // unknown is bad for the level, and also counted on its own
  }
  return { ...counts, empty: false, data: true, unknown };
}

/**
 * What the report says. With any eligible request of unknown outcome the
 * state is `unknown`: the level shown is a lower bound, never a success claim.
 */
export function reportedLevel(counts) {
  if (!counts.data) return { state: "no_data", level: null };
  const level = serviceLevel(counts);
  if (counts.unknown > 0) return { state: "unknown", lower_bound: level, unknown: counts.unknown, claim: null };
  return { state: "measured", level, claim: level };
}

/**
 * The reported service level is computed only over requests with a *known*
 * outcome. A request whose outcome is unknown (telemetry missing) is bad by
 * default for reporting: absence of evidence is not evidence of success.
 *
 * @returns {number|null}  good / eligible in [0,1], or null when there is no data.
 */
export function serviceLevel(counts) {
  if (!counts.data || counts.eligible === 0) return null;
  return counts.good / counts.eligible;
}

/**
 * Diagnostic sampling must not change business totals. Given a full counter
 * set and a sampling fraction applied to *diagnostics only*, the business
 * totals are the input unchanged; only the diagnostic volume scales.
 */
export function sampleDiagnostics(counts, fraction) {
  const diagnostics = Math.round((counts.eligible) * fraction);
  return { business: { ...counts }, diagnostics, fraction };
}

// ----------------------------------------------------------------------------
// 1.1.0 (#753 c3, c4): monitoring uncertainty, bounded diagnostics, sampling of
// diagnostic rows (never of business counters), scrubbing and retention.
// ----------------------------------------------------------------------------

export const MONITORING = Object.freeze({ MEASURED: "measured", UNCERTAIN: "uncertain" });

/**
 * The blind spot the evaluator cannot cover itself: when the whole Cloudflare
 * path (Worker, cron and the store the evaluator reads) is unavailable, no
 * in-platform evaluation runs, so nothing in-platform can report uncertainty.
 * Only the external heartbeat (#573, owner decision 2026-12-15: external
 * service) can see that state.
 */
export const BLIND_SPOT = Object.freeze({
  condition: "entire_cloudflare_path_unavailable",
  detectable_in_platform: false,
  covered_by: "#573 external heartbeat",
});

/**
 * Decide whether the reported numbers are measured or uncertain. An
 * evaluation counts as good only if it ran, succeeded, saw rows and its logs
 * were not suppressed. One with an unreadable or future time is no evidence.
 * Once the newest good evaluation is two configured
 * intervals old the state is `uncertain`: the evaluator reports it on its next
 * run, which is at most two intervals after the last good one.
 *
 * @param {Array<{at, ok, rows, logs_suppressed?}>} evaluations
 * @param {{interval_ms:number, now:string}} cfg
 */
export function monitoringState(evaluations, { interval_ms, now }) {
  const t = Date.parse(now);
  const sorted = evaluations.filter((e) => Date.parse(e.at) <= t).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const good = sorted.filter((e) => e.ok === true && e.rows > 0 && e.logs_suppressed !== true);
  const lastGood = good.length ? good[good.length - 1] : null;
  const latest = sorted.length ? sorted[sorted.length - 1] : null;
  const reasons = [];
  if (latest && latest.ok !== true) reasons.push("evaluation_failed");
  if (latest && latest.ok === true && !(latest.rows > 0)) reasons.push("zero_rows");
  if (latest && latest.logs_suppressed === true) reasons.push("logs_suppressed");
  if (!latest) reasons.push(evaluations.length ? "no_readable_evaluation_time" : "never_evaluated");
  const age = lastGood ? t - Date.parse(lastGood.at) : Infinity;
  const uncertain = !(age < 2 * interval_ms);
  return {
    state: uncertain ? MONITORING.UNCERTAIN : MONITORING.MEASURED,
    last_good_at: lastGood ? lastGood.at : null,
    age_ms: Number.isFinite(age) ? age : null,
    reasons: uncertain ? (reasons.length ? reasons : ["no_recent_good_evaluation"]) : [],
    // Missing telemetry never improves the reported level.
    service_level_claimable: !uncertain,
  };
}

/** Attributes a diagnostic row may carry; everything else is dropped. */
export const DIAGNOSTIC_ALLOWLIST = Object.freeze(["logical_id", "at", "route_class", "outcome", "reason", "latency_ms", "job", "slot"]);

const MARKER_PATTERNS = [/0x[0-9a-fA-F]{6,}/, /wallet[:=]/i, /portfolio[:=]/i, /[?&][a-z_]+=/i, /PRIVATE/];

/** Keep only allow-listed attributes; redact any value that looks like a body, query, wallet or portfolio. */
export function scrubDiagnostic(row) {
  const out = {};
  for (const k of DIAGNOSTIC_ALLOWLIST) {
    if (!(k in row)) continue;
    const v = row[k];
    out[k] = typeof v === "string" && MARKER_PATTERNS.some((re) => re.test(v)) ? "[redacted]" : v;
  }
  return out;
}

/** Deterministic per-request sampling of diagnostic rows (FNV-1a of the logical id). */
export function sampledIn(logical_id, fraction) {
  if (fraction >= 1) return true;
  if (fraction <= 0) return false;
  let h = 0x811c9dc5;
  for (const ch of String(logical_id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h / 0x100000000 < fraction;
}

/**
 * Build the diagnostic log for a stream: sampled, scrubbed rows. Business
 * totals are counted from every request, never from the sample.
 */
export function diagnosticsFor(stream, fraction) {
  const { requests, excluded } = dedupeEligibility(stream);
  const business = reconcile(requests, (r) => r.outcome);
  const rows = [];
  for (const r of stream) if (sampledIn(r.logical_id, fraction)) rows.push(scrubDiagnostic(r));
  return { business: { ...business, excluded: excluded.size }, rows, fraction };
}

/** Drop diagnostic rows older than the retention period. */
export function retainDiagnostics(rows, { now, retention_ms }) {
  const t = Date.parse(now);
  return rows.filter((r) => Number.isFinite(Date.parse(r.at)) && t - Date.parse(r.at) < retention_ms);
}
