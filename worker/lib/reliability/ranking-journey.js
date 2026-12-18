// worker/lib/reliability/ranking-journey.js — Reliability E7 (#759), journey reader.
// ----------------------------------------------------------------------------
// release-gate.js (#886) judges payload objects that a caller has already
// extracted. This module reads the real /api/v1 responses of one seeded
// ranking journey and judges them together, so that a release can be held
// when every route answers 200 but the published numbers are wrong.
//
//   journeyPlan()      the routes to read for one cohort and its ranked members
//   evaluateJourney()  responses + the release's expected identity → verdict
//
// The journey covers the ranking, the snapshot list, each ranked member's
// capitalization detail and history, the cohort's coverage and the
// corrections log. The rendered research page is judged separately, by the
// E7/6 browser pass (not run here).
//
// Every check reports its own hold. inspectRanking() in release-gate.js stops
// at the first anomaly; a journey reports all of them, so one bad release
// does not hide a second fault behind the first.
//
// What a hold means, and the first containment step, is in SEMANTIC_RESPONSE
// (release-gate.js) for the shared reasons and JOURNEY_RESPONSE below for the
// journey-only ones. Runbook: docs/ops/semantic-release-hold.md.
//
// Pure: no I/O, no clock. The caller supplies the seeded clock. The verdict is
// always marked synthetic, so it never counts toward user success.
// ----------------------------------------------------------------------------

import { HOLD_REASON, SEMANTIC_RESPONSE, SEMANTIC_OWNER, ROUTE_CLASS, classifyRoute, freshWithin } from "./release-gate.js";
import { circulatingCapUsd, parseDecimal } from "../cap-math.js";

export const RANKING_JOURNEY_VERSION = "1.0.0";

/** Journey-only hold reasons. Shared reasons come from HOLD_REASON. */
export const JOURNEY_HOLD = Object.freeze({
  // A higher rank has a smaller published value than the rank below it.
  RANK_VALUE_INVERSION: "rank_value_inversion",
  // The served value is not price × supply of the served observations.
  VALUE_NOT_REPRODUCIBLE: "value_not_reproducible",
  // Two routes of the same journey disagree about a subject or the snapshot.
  CROSS_ROUTE_MISMATCH: "cross_route_mismatch",
  // The journey's routes do not all describe the release's cohort and snapshot.
  COHORT_IDENTITY_MISMATCH: "cohort_identity_mismatch",
  // An underlying observation is older than the freshness budget at the seeded
  // clock. Publication time is never used: republishing does not renew a fact.
  STALE_FACT: "stale_fact",
});

export const JOURNEY_RESPONSE = Object.freeze({
  [JOURNEY_HOLD.RANK_VALUE_INVERSION]: { effect: "hold_publication", action: "Keep the last good ranking. The order does not follow the values: rebuild the snapshot from its rows and compare before serving." },
  [JOURNEY_HOLD.VALUE_NOT_REPRODUCIBLE]: { effect: "hold_publication", action: "Keep the last good ranking. Recompute the capitalization from the cited price and supply observations; if the stored value differs, treat the snapshot as corrupt and reconstruct it." },
  [JOURNEY_HOLD.CROSS_ROUTE_MISMATCH]: { effect: "hold_publication", action: "Do not publish. Two routes disagree about the same snapshot: find which read path is stale (cache, alias or restored table) before anything is served." },
  [JOURNEY_HOLD.COHORT_IDENTITY_MISMATCH]: { effect: "hold_release", action: "The candidate serves a different cohort or snapshot from the one in its release evidence. Rebuild the evidence against the served snapshot, or correct the alias." },
  [JOURNEY_HOLD.STALE_FACT]: { effect: "hold_publication", action: "Serve the ranking only with its age shown, or withhold the stale member. A new publication time does not make an old observation fresh." },
});

const responseFor = (reason) => ({ ...(SEMANTIC_RESPONSE[reason] || JOURNEY_RESPONSE[reason]), owner_issue: SEMANTIC_OWNER });

/**
 * The routes of one journey. `subjects` are the ranked subject ids the release
 * evidence names; each gets a detail read and a history read.
 */
export function journeyPlan({ cohort, subjects = [] }) {
  const enc = encodeURIComponent;
  const routes = [
    { key: "ranking", path: `/api/v1/rankings/${enc(cohort)}`, applicable: true },
    { key: "snapshots", path: `/api/v1/rankings/${enc(cohort)}/snapshots`, applicable: true },
    { key: "coverage", path: `/api/v1/coverage?cohort=${enc(cohort)}`, applicable: true },
    { key: "corrections", path: "/api/v1/corrections", applicable: true },
  ];
  for (const s of subjects) {
    routes.push({ key: `detail:${s}`, path: `/api/v1/assets/${enc(s)}/capitalization`, applicable: true, subject: s });
    routes.push({ key: `history:${s}`, path: `/api/v1/assets/${enc(s)}/capitalization/history`, applicable: true, subject: s });
  }
  return routes;
}

// Exact comparison of two non-negative decimal strings. null when either is
// not a decimal.
function cmpDecimal(a, b) {
  const x = typeof a === "string" ? parseDecimal(a) : null;
  const y = typeof b === "string" ? parseDecimal(b) : null;
  if (!x || !y) return null;
  const s = Math.max(x.scale, y.scale);
  const xi = x.int * 10n ** BigInt(s - x.scale), yi = y.int * 10n ** BigInt(s - y.scale);
  return xi < yi ? -1 : xi > yi ? 1 : 0;
}

const msOf = (iso) => (typeof iso === "string" && !Number.isNaN(Date.parse(iso)) ? Date.parse(iso) : null);

// Read one response. Returns { route_class, body } where body is null unless
// the response is a JSON envelope with HTTP 200.
function readResponse(r) {
  if (!r) return { route_class: null, body: null, missing: true };
  const ct = r.content_type || "";
  let body = null;
  if (ct.includes("application/json")) { try { body = JSON.parse(r.text); } catch { body = null; } }
  const isJson = body != null && typeof body === "object";
  const cls = classifyRoute({
    status: r.status,
    content_type: isJson ? "application/json" : ct || "text/html",
    rendered_ok: r.rendered_ok,
    session_valid: r.session_valid,
    withheld: isJson && body.status === "withheld",
    empty: isJson && Array.isArray(body.data) && body.data.length === 0,
    synthetic: true,
  });
  if (!isJson && cls.class === ROUTE_CLASS.OK) cls.class = ROUTE_CLASS.API_HTML_FAILURE;
  return { route_class: cls.class, body: r.status === 200 && isJson ? body : null, http_status: r.status };
}

/**
 * Judge one journey.
 *
 * responses: { [route key]: { status, content_type, text } } as read from the
 *   candidate (journeyPlan() keys). A route with no entry is a missing result.
 * expected: the release evidence for this journey:
 *   { release_revision, cohort, snapshot_id, content_hash, ranked,
 *     policy_versions: { inclusion, source, netting, arithmetic, builder },
 *     subjects: [ranked subject ids, rank order] }
 * revision_identity: the revision the candidate reports serving.
 * clock_ms: the seeded clock. budget_s: inclusive freshness budget for facts.
 */
export function evaluateJourney({ responses, expected, revision_identity, clock_ms, budget_s }) {
  const holds = [];
  const hold = (reason, at, detail = {}) => holds.push({ reason, route: at, ...detail, expected_response: responseFor(reason) });
  const plan = journeyPlan({ cohort: expected.cohort, subjects: expected.subjects || [] });
  const read = {};
  const verdicts = [];
  for (const p of plan) {
    const r = readResponse(responses[p.key]);
    read[p.key] = r;
    verdicts.push({ route: p.path, key: p.key, http_status: r.http_status ?? null, class: r.route_class, synthetic: true, counts_toward_user_success: false });
    if (p.applicable && !r.body) hold(HOLD_REASON.MISSING_APPLICABLE_RESULT, p.path, { observed: r.missing ? "no result" : `${r.http_status} ${r.route_class}` });
  }
  if (revision_identity !== expected.release_revision) {
    hold(HOLD_REASON.INCONSISTENT_REVISION_IDENTITY, null, { expected: expected.release_revision, observed: revision_identity });
  }

  const observed = { cohort: null, snapshot_id: null, content_hash: null, ranked: null, policy_versions: null };
  const rk = read.ranking.body;
  const rankRows = [];
  if (rk) {
    const snap = rk.meta?.coverage?.snapshot || {};
    Object.assign(observed, { cohort: snap.cohort ?? null, snapshot_id: snap.snapshot_id ?? null, content_hash: snap.content_hash ?? null,
      ranked: snap.universe?.ranked ?? null, policy_versions: snap.policy_versions ?? null });
    const at = "/api/v1/rankings/" + expected.cohort;
    if (observed.cohort !== expected.cohort || observed.snapshot_id !== expected.snapshot_id) {
      hold(JOURNEY_HOLD.COHORT_IDENTITY_MISMATCH, at, { expected: { cohort: expected.cohort, snapshot_id: expected.snapshot_id }, observed: { cohort: observed.cohort, snapshot_id: observed.snapshot_id } });
    }
    if (!rk.meta?.as_of || !snap.snapshot_at || !snap.published_at) {
      hold(HOLD_REASON.MISSING_TIMESTAMP, at, { observed: { as_of: rk.meta?.as_of ?? null, snapshot_at: snap.snapshot_at ?? null, published_at: snap.published_at ?? null } });
    }
    if (observed.content_hash !== expected.content_hash) {
      hold(HOLD_REASON.MISMATCHED_SNAPSHOT_HASH, at, { expected: expected.content_hash, observed: observed.content_hash });
    }
    const pv = observed.policy_versions || {};
    const pvDiff = Object.keys(expected.policy_versions || {}).filter((k) => pv[k] !== expected.policy_versions[k]);
    if (pvDiff.length) hold(HOLD_REASON.UNEXPECTED_POLICY_REVISION, at, { expected: expected.policy_versions, observed: pv, fields: pvDiff });

    for (const row of Array.isArray(rk.data) ? rk.data : []) if (row.rank_status === "ranked") rankRows.push(row);
    const ranks = rankRows.map((r) => r.rank);
    const denominators = { rows: rankRows.length, universe: observed.ranked, meta: rk.meta?.coverage?.ranked ?? null };
    if (Object.values(denominators).some((n) => n !== expected.ranked)) {
      hold(HOLD_REASON.CHANGED_DENOMINATOR, at, { expected: expected.ranked, observed: denominators });
    }
    // Ranks are served as 1..n. A repeated rank is a duplicate; ranks served
    // out of order, or unique ranks with a gap, are a reordering.
    const duplicate = new Set(ranks).size !== ranks.length;
    const descending = ranks.some((r, i) => i > 0 && r < ranks[i - 1]);
    const gap = !duplicate && ranks.some((r, i) => r !== i + 1);
    if (duplicate) hold(HOLD_REASON.DUPLICATE_RANK, at, { observed: ranks });
    if (descending || gap) hold(HOLD_REASON.REORDERED_RANKS, at, { observed: ranks });
    // Financial order: rank i must not be worth less than rank i + 1. Equal
    // values are allowed (the tie policy gives them distinct ranks).
    const byRank = [...rankRows].sort((a, b) => a.rank - b.rank);
    for (let i = 1; i < byRank.length; i++) {
      const c = cmpDecimal(valueOf(byRank[i - 1]), valueOf(byRank[i]));
      if (c === -1) hold(JOURNEY_HOLD.RANK_VALUE_INVERSION, at, { observed: { [`rank ${byRank[i - 1].rank}`]: valueOf(byRank[i - 1]), [`rank ${byRank[i].rank}`]: valueOf(byRank[i]) } });
    }
    const servedSubjects = byRank.map((r) => r.subject?.subject_id);
    if (expected.subjects && JSON.stringify(servedSubjects) !== JSON.stringify(expected.subjects)) {
      hold(JOURNEY_HOLD.COHORT_IDENTITY_MISMATCH, at, { expected: { subjects: expected.subjects }, observed: { subjects: servedSubjects } });
    }
  }

  // The snapshot list must carry the same hash for the same snapshot.
  const sl = read.snapshots.body;
  if (sl) {
    const at = `/api/v1/rankings/${expected.cohort}/snapshots`;
    const entry = (Array.isArray(sl.data) ? sl.data : []).find((s) => s.snapshot_id === expected.snapshot_id);
    if (!entry) hold(JOURNEY_HOLD.COHORT_IDENTITY_MISMATCH, at, { expected: expected.snapshot_id, observed: "snapshot not listed" });
    else {
      if (entry.content_hash !== expected.content_hash) hold(HOLD_REASON.MISMATCHED_SNAPSHOT_HASH, at, { expected: expected.content_hash, observed: entry.content_hash });
      if (entry.universe?.ranked !== expected.ranked) hold(HOLD_REASON.CHANGED_DENOMINATOR, at, { expected: expected.ranked, observed: entry.universe?.ranked ?? null });
    }
  }

  // Coverage: every metric row belongs to the snapshot; the entity numerator
  // is the ranked count.
  const cv = read.coverage.body;
  if (cv) {
    const at = `/api/v1/coverage?cohort=${expected.cohort}`;
    const rows = Array.isArray(cv.data) ? cv.data : [];
    const foreign = rows.filter((r) => r.snapshot_id !== expected.snapshot_id).map((r) => r.snapshot_id);
    if (foreign.length) hold(JOURNEY_HOLD.CROSS_ROUTE_MISMATCH, at, { expected: expected.snapshot_id, observed: [...new Set(foreign)] });
    const entity = rows.find((r) => r.metric === "entity" && (r.chain ?? "*") === "*");
    if (entity && entity.status === "computed" && entity.numerator !== String(expected.ranked)) {
      hold(HOLD_REASON.CHANGED_DENOMINATOR, at, { expected: String(expected.ranked), observed: entity.numerator });
    }
  }

  // Each ranked member: detail and history agree with the ranking, the value
  // is reproducible from the served observations, and the facts are fresh.
  const facts = [];
  for (const s of expected.subjects || []) {
    const row = rankRows.find((r) => r.subject?.subject_id === s) || null;
    const d = read[`detail:${s}`].body?.data || null;
    const atD = `/api/v1/assets/${s}/capitalization`;
    if (d) {
      if (d.snapshot_id !== expected.snapshot_id) hold(JOURNEY_HOLD.CROSS_ROUTE_MISMATCH, atD, { subject: s, field: "snapshot_id", expected: expected.snapshot_id, observed: d.snapshot_id });
      if (row && d.rank !== row.rank) hold(JOURNEY_HOLD.CROSS_ROUTE_MISMATCH, atD, { subject: s, field: "rank", expected: row.rank, observed: d.rank });
      if (row && valueOf(d) !== valueOf(row)) hold(JOURNEY_HOLD.CROSS_ROUTE_MISMATCH, atD, { subject: s, field: "value", expected: valueOf(row), observed: valueOf(d) });
      const times = [d.price?.observed_at, d.supply?.observed_at];
      if (times.some((t) => msOf(t) == null)) hold(HOLD_REASON.MISSING_TIMESTAMP, atD, { subject: s, observed: { price: d.price?.observed_at ?? null, supply: d.supply?.observed_at ?? null } });
      else {
        const oldest = Math.min(...times.map(msOf));
        const age = Math.floor((clock_ms - oldest) / 1000);
        const f = freshWithin(age, budget_s);
        facts.push({ subject: s, oldest_observed_at: new Date(oldest).toISOString(), fact_age_s: age, budget_s, fresh: f.fresh });
        if (!f.fresh) hold(JOURNEY_HOLD.STALE_FACT, atD, { subject: s, expected: `<= ${budget_s} s`, observed: `${age} s`, oldest_observed_at: new Date(oldest).toISOString() });
      }
      if (d.price && d.supply && (d.price.quote_currency || "USD") === "USD" && !d.fx) {
        const cap = circulatingCapUsd({ base: d.supply.value, decimals: d.supply.decimals }, { amount: d.price.value, currency: "USD" });
        if (cap.status !== "computed" || cap.value !== valueOf(d)) {
          hold(JOURNEY_HOLD.VALUE_NOT_REPRODUCIBLE, atD, { subject: s, expected: cap.value ?? cap.status, observed: valueOf(d) });
        }
      }
    }
    const h = read[`history:${s}`].body;
    if (h) {
      const pt = (Array.isArray(h.data) ? h.data : []).find((x) => x.snapshot_id === expected.snapshot_id);
      const atH = `/api/v1/assets/${s}/capitalization/history`;
      if (!pt) hold(JOURNEY_HOLD.CROSS_ROUTE_MISMATCH, atH, { subject: s, field: "snapshot_id", expected: expected.snapshot_id, observed: "no point for the snapshot" });
      else if (row && (pt.rank !== row.rank || valueOf(pt) !== valueOf(row))) {
        hold(JOURNEY_HOLD.CROSS_ROUTE_MISMATCH, atH, { subject: s, field: "rank/value", expected: { rank: row.rank, value: valueOf(row) }, observed: { rank: pt.rank, value: valueOf(pt) } });
      }
    }
  }

  return {
    version: RANKING_JOURNEY_VERSION,
    pass: holds.length === 0,
    holds,
    hold_reasons: [...new Set(holds.map((h) => h.reason))].sort(),
    route_verdicts: verdicts,
    identities: { expected: { release_revision: expected.release_revision, cohort: expected.cohort, snapshot_id: expected.snapshot_id, content_hash: expected.content_hash, ranked: expected.ranked },
      observed: { release_revision: revision_identity ?? null, cohort: observed.cohort, snapshot_id: observed.snapshot_id, content_hash: observed.content_hash, ranked: observed.ranked } },
    facts,
    seeded_clock: { now: new Date(clock_ms).toISOString(), budget_s, inclusive: true, fact_age_from: "observation observed_at, never published_at" },
    synthetic: true,
    counts_toward_user_success: false,
  };
}

// The published value of a ranking row, detail or history point.
function valueOf(x) {
  if (!x) return null;
  const m = x.circulating_market_cap || x.indicative_value;
  return m ? m.value ?? null : null;
}
