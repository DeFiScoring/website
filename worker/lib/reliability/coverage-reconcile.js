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

export const COVERAGE_RECONCILE_VERSION = "1.0.0";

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
 * @returns {{requests: Map<string, object>, excluded: Map<string, string>}}
 *   requests: logical_id -> first-seen record (eligible). excluded: logical_id -> reason.
 */
export function dedupeEligibility(stream) {
  const requests = new Map();
  const excluded = new Map();
  const seen = new Set();
  for (const r of stream) {
    const id = r.logical_id;
    if (seen.has(id)) { excluded.set(id, EXCLUSION.DUPLICATE); continue; }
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
    const o = outcomeOf(rec);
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
