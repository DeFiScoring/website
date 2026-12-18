// worker/lib/reliability/release-gate.js — Reliability E7 (#759).
// ----------------------------------------------------------------------------
// Gate release evidence on a seeded ranking journey and rehearse the semantic
// failure response. A route returning HTTP 200 is not proof of health: each
// seeded anomaly (duplicate or reordered ranks, a missing timestamp, a changed
// cohort denominator, an unexpected policy revision, a mismatched snapshot
// hash) yields its own hold reason. Synthetic probes never inflate user
// success statistics.
//
// Pure functions; the suite drives them with a seeded-clock fixture.
// ----------------------------------------------------------------------------

export const RELEASE_GATE_VERSION = "1.0.0";

export const HOLD_REASON = Object.freeze({
  DUPLICATE_RANK: "duplicate_rank",
  REORDERED_RANKS: "reordered_ranks",
  MISSING_TIMESTAMP: "missing_timestamp",
  CHANGED_DENOMINATOR: "changed_cohort_denominator",
  UNEXPECTED_POLICY_REVISION: "unexpected_policy_revision",
  MISMATCHED_SNAPSHOT_HASH: "mismatched_snapshot_hash",
  MISSING_APPLICABLE_RESULT: "missing_applicable_result",
  INCONSISTENT_REVISION_IDENTITY: "inconsistent_revision_identity",
  STALE_FACT: "stale_fact",
});

export const ROUTE_CLASS = Object.freeze({
  OK: "ok",
  VALID_EMPTY: "valid_empty",          // eligible empty/withheld response
  WITHHELD: "withheld",
  API_HTML_FAILURE: "api_html_failure",       // API returned HTML, not data
  RENDER_BROKEN: "render_broken",             // healthy API, broken rendering
  SESSION_EXPIRED: "session_expired",
});

/**
 * The expected response to each semantic failure (#759). Every hold reason
 * and every non-ok route class has one: what happens to the release or
 * publication, and the owner's first step. gateRelease() attaches it to each
 * hold so a responder does not have to work it out under pressure.
 *   effect   hold_release      the candidate release does not ship
 *            hold_publication  the affected payload is not published; the
 *                              last good one stays up, marked by its age
 *            investigate       nothing is held; a route is degraded
 */
export const SEMANTIC_RESPONSE = Object.freeze({
  [HOLD_REASON.DUPLICATE_RANK]: { effect: "hold_publication", action: "Keep the last good ranking; rebuild the ranking from its snapshot and find the job step that emitted the duplicate." },
  [HOLD_REASON.REORDERED_RANKS]: { effect: "hold_publication", action: "Keep the last good ranking; compare the payload with the snapshot ordering before republishing." },
  [HOLD_REASON.MISSING_TIMESTAMP]: { effect: "hold_publication", action: "Do not publish an undated ranking; restore the as-of from the snapshot record or withhold." },
  [HOLD_REASON.CHANGED_DENOMINATOR]: { effect: "hold_publication", action: "Confirm whether the cohort change was approved; if not, republish from the approved cohort, otherwise update the expected value through review." },
  [HOLD_REASON.UNEXPECTED_POLICY_REVISION]: { effect: "hold_publication", action: "Find which policy revision produced the payload; publish only under the approved revision." },
  [HOLD_REASON.MISMATCHED_SNAPSHOT_HASH]: { effect: "hold_publication", action: "Treat the payload as not from its snapshot; reconstruct from the snapshot and compare before anything is served." },
  [HOLD_REASON.MISSING_APPLICABLE_RESULT]: { effect: "hold_release", action: "Run the missing journey checks against the candidate; a release does not ship on missing evidence." },
  [HOLD_REASON.INCONSISTENT_REVISION_IDENTITY]: { effect: "hold_release", action: "Rebuild the evidence against one revision; never combine evidence from two builds." },
  [HOLD_REASON.STALE_FACT]: { effect: "hold_publication", action: "Keep the last good payload, marked by its age; refresh the underlying fact from its source, since republishing never renews fact age." },
  [ROUTE_CLASS.API_HTML_FAILURE]: { effect: "investigate", action: "The API returned HTML (an error page): check the Worker route and the upstream error before trusting any data." },
  [ROUTE_CLASS.RENDER_BROKEN]: { effect: "investigate", action: "The API is healthy but the page does not render: roll back the site build, not the data." },
  [ROUTE_CLASS.SESSION_EXPIRED]: { effect: "investigate", action: "Not a service failure: the probe's session expired. Refresh the probe identity; count nothing against users." },
});
export const SEMANTIC_OWNER = "#759";

/**
 * Freshness against an inclusive budget: a fact at exactly the budget passes,
 * one past it fails. Publication time never renews fact age.
 *
 * @param {number} factAgeS   age of the underlying fact, seconds
 * @param {number} budgetS    inclusive freshness budget, seconds
 */
export function freshWithin(factAgeS, budgetS) {
  return { fresh: factAgeS <= budgetS, fact_age_s: factAgeS, budget_s: budgetS };
}

/** Re-publishing an old observation a second ago cannot renew its fact age. */
export function renewedFactAge(observedAtS, nowS) {
  return nowS - observedAtS;   // independent of any (re)publication time
}

/**
 * Inspect a ranking payload for seeded anomalies. Returns the first hold
 * reason, or null when the payload is coherent. Even when every route returns
 * 200, an anomaly yields its own hold reason.
 *
 * @param {object} payload
 * @param {number[]} payload.ranks
 * @param {string|null} payload.timestamp
 * @param {number} payload.cohort_denominator
 * @param {number} payload.expected_denominator
 * @param {string} payload.policy_revision
 * @param {string} payload.expected_policy_revision
 * @param {string} payload.snapshot_hash
 * @param {string} payload.expected_snapshot_hash
 */
export function inspectRanking(payload) {
  const ranks = payload.ranks ?? [];
  if (new Set(ranks).size !== ranks.length) return HOLD_REASON.DUPLICATE_RANK;
  for (let i = 1; i < ranks.length; i++) if (ranks[i] < ranks[i - 1]) return HOLD_REASON.REORDERED_RANKS;
  if (!payload.timestamp) return HOLD_REASON.MISSING_TIMESTAMP;
  if (payload.cohort_denominator !== payload.expected_denominator) return HOLD_REASON.CHANGED_DENOMINATOR;
  if (payload.policy_revision !== payload.expected_policy_revision) return HOLD_REASON.UNEXPECTED_POLICY_REVISION;
  if (payload.snapshot_hash !== payload.expected_snapshot_hash) return HOLD_REASON.MISMATCHED_SNAPSHOT_HASH;
  return null;
}

/**
 * Classify a route outcome for the release gate. Synthetic probes are flagged
 * so they never inflate user success statistics.
 */
export function classifyRoute({ status, content_type, rendered_ok, session_valid, withheld, empty, synthetic }) {
  let cls;
  if (session_valid === false) cls = ROUTE_CLASS.SESSION_EXPIRED;
  else if (status === 200 && content_type && content_type.includes("text/html") && rendered_ok === false) cls = ROUTE_CLASS.RENDER_BROKEN;
  else if (content_type && content_type.includes("text/html")) cls = ROUTE_CLASS.API_HTML_FAILURE;
  else if (withheld) cls = ROUTE_CLASS.WITHHELD;
  else if (empty) cls = ROUTE_CLASS.VALID_EMPTY;
  else cls = ROUTE_CLASS.OK;
  return { class: cls, synthetic: synthetic === true, counts_toward_user_success: synthetic !== true };
}

/**
 * The release-evidence gate. It fails on a missing applicable result or an
 * inconsistent revision identity, and attaches route verdicts and the
 * seeded-clock configuration.
 */
export function gateRelease({ results, revision_identity, expected_revision, seeded_clock, freshness_budget_s = null }) {
  const holds = [];
  // Optional freshness: fact age from the observation time on the seeded clock, never from publication.
  if (freshness_budget_s != null && seeded_clock?.now_s != null) {
    for (const r of results) {
      if (r.observed_at_s == null) continue;
      const f = freshWithin(renewedFactAge(r.observed_at_s, seeded_clock.now_s), freshness_budget_s);
      if (!f.fresh) holds.push({ route: r.route ?? "ranking", reason: HOLD_REASON.STALE_FACT, fact_age_s: f.fact_age_s, budget_s: f.budget_s });
    }
  }
  const missing = results.filter((r) => r.applicable && r.result == null);
  if (missing.length) holds.push({ reason: HOLD_REASON.MISSING_APPLICABLE_RESULT, count: missing.length });
  if (revision_identity !== expected_revision) holds.push({ reason: HOLD_REASON.INCONSISTENT_REVISION_IDENTITY, revision_identity, expected_revision });
  for (const r of results) {
    const h = inspectRanking(r);
    if (h) holds.push({ route: r.route ?? "ranking", reason: h });
  }
  return {
    pass: holds.length === 0,
    holds: holds.map((h) => ({ ...h, expected_response: { ...SEMANTIC_RESPONSE[h.reason], owner_issue: SEMANTIC_OWNER } })),
    route_verdicts: results.map((r) => ({ route: r.route, verdict: inspectRanking(r) ?? "ok" })),
    seeded_clock,
  };
}

/**
 * A tabletop semantic-failure record: can a responder identify affected users,
 * the accountable role, allowed containment, next update and unresolved access
 * within the timebox? Contact details stay private.
 */
export function tabletopRecord({ scenario, identified_users, accountable_role, containment, next_update, unresolved_access, within_minutes }) {
  return {
    scenario,
    identified_users, accountable_role, containment, next_update, unresolved_access,
    responder_within_minutes: within_minutes,
    contact_details: "[redacted — private]",
  };
}
