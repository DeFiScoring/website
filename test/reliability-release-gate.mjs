// test/reliability-release-gate.mjs — Reliability E7 (#759).
// ----------------------------------------------------------------------------
// Gate release evidence on a seeded ranking journey and rehearse the semantic
// failure response. Offline; the clock is seeded and every payload synthetic.
//
//   node test/reliability-release-gate.mjs
// ----------------------------------------------------------------------------
import { freshWithin, renewedFactAge, inspectRanking, classifyRoute, gateRelease, tabletopRecord, HOLD_REASON, ROUTE_CLASS } from "../worker/lib/reliability/release-gate.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = 1_000_000; // seeded clock (seconds)

// 1. Inclusive budget: 3600 s passes, 3601 s fails; re-publishing never renews fact age.
{
  check("E7/1: a fact at exactly the 3,600-second budget passes freshness", freshWithin(3600, 3600).fresh === true, null);
  check("E7/1: a fact at 3,601 seconds fails freshness", freshWithin(3601, 3600).fresh === false, null);
  const sevenDays = 7 * 86400;
  const age = renewedFactAge(NOW - sevenDays, NOW); // re-published 1 s ago
  check("E7/1: re-publishing a seven-day-old observation one second ago cannot renew its fact age", age === sevenDays, { age });
}

// 2. Each seeded anomaly yields its own hold reason even when every route returns 200.
{
  const base = { ranks: [1, 2, 3], timestamp: "2026-12-15T00:00:00Z", cohort_denominator: 25, expected_denominator: 25, policy_revision: "r1", expected_policy_revision: "r1", snapshot_hash: "h1", expected_snapshot_hash: "h1" };
  check("E7/2: duplicate ranks yield duplicate_rank", inspectRanking({ ...base, ranks: [1, 2, 2] }) === HOLD_REASON.DUPLICATE_RANK, null);
  check("E7/2: reordered ranks yield reordered_ranks", inspectRanking({ ...base, ranks: [2, 1, 3] }) === HOLD_REASON.REORDERED_RANKS, null);
  check("E7/2: a missing timestamp yields missing_timestamp", inspectRanking({ ...base, timestamp: null }) === HOLD_REASON.MISSING_TIMESTAMP, null);
  check("E7/2: a changed cohort denominator yields its hold reason", inspectRanking({ ...base, cohort_denominator: 26 }) === HOLD_REASON.CHANGED_DENOMINATOR, null);
  check("E7/2: an unexpected policy revision yields its hold reason", inspectRanking({ ...base, policy_revision: "r9" }) === HOLD_REASON.UNEXPECTED_POLICY_REVISION, null);
  check("E7/2: a mismatched snapshot hash yields its hold reason", inspectRanking({ ...base, snapshot_hash: "hX" }) === HOLD_REASON.MISMATCHED_SNAPSHOT_HASH, null);
  check("E7/2: a coherent payload yields no hold reason", inspectRanking(base) === null, null);
}

// 3. Classify valid empty / withheld / HTML-failure / broken-render / expired-session separately; probes never inflate success stats.
{
  check("E7/3: a valid empty response is classified separately", classifyRoute({ status: 200, content_type: "application/json", empty: true }).class === ROUTE_CLASS.VALID_EMPTY, null);
  check("E7/3: a withheld response is classified separately", classifyRoute({ status: 200, content_type: "application/json", withheld: true }).class === ROUTE_CLASS.WITHHELD, null);
  check("E7/3: a failed API returning HTML is classified separately", classifyRoute({ status: 200, content_type: "text/html", rendered_ok: true }).class === ROUTE_CLASS.API_HTML_FAILURE, null);
  check("E7/3: a broken rendering with a healthy API is classified separately", classifyRoute({ status: 200, content_type: "text/html", rendered_ok: false }).class === ROUTE_CLASS.RENDER_BROKEN, null);
  check("E7/3: an expired private session is classified separately", classifyRoute({ status: 200, content_type: "application/json", session_valid: false }).class === ROUTE_CLASS.SESSION_EXPIRED, null);
  const probe = classifyRoute({ status: 200, content_type: "application/json", synthetic: true });
  check("E7/3: a synthetic probe never inflates user success statistics", probe.counts_toward_user_success === false, probe);
}

// 4. The gate fails on a missing applicable result or an inconsistent revision identity, attaching verdicts and the seeded clock.
{
  const good = { route: "/api/v1/rankings", applicable: true, result: {}, ranks: [1, 2], timestamp: "t", cohort_denominator: 2, expected_denominator: 2, policy_revision: "r1", expected_policy_revision: "r1", snapshot_hash: "h", expected_snapshot_hash: "h" };
  const missing = { ...good, result: null };
  const g1 = gateRelease({ results: [good], revision_identity: "r1", expected_revision: "r1", seeded_clock: NOW });
  check("E7/4: a coherent journey passes the gate", g1.pass === true, g1);
  const g2 = gateRelease({ results: [missing], revision_identity: "r1", expected_revision: "r1", seeded_clock: NOW });
  check("E7/4: a missing applicable result fails the gate", g2.pass === false && g2.holds.some((h) => h.reason === HOLD_REASON.MISSING_APPLICABLE_RESULT), g2.holds);
  const g3 = gateRelease({ results: [good], revision_identity: "r9", expected_revision: "r1", seeded_clock: NOW });
  check("E7/4: an inconsistent revision identity fails the gate", g3.pass === false && g3.holds.some((h) => h.reason === HOLD_REASON.INCONSISTENT_REVISION_IDENTITY), g3.holds);
  check("E7/4: the gate attaches route verdicts and the seeded-clock configuration", Array.isArray(g1.route_verdicts) && g1.seeded_clock === NOW, { verdicts: g1.route_verdicts, clock: g1.seeded_clock });
}

// 5. Tabletop: one stale ranking and one missing-monitor scenario, within ten minutes, contacts private.
{
  for (const scenario of ["stale_ranking", "missing_monitor"]) {
    const rec = tabletopRecord({ scenario, identified_users: "cohort-25", accountable_role: "on-call data engineer", containment: "withhold ranking", next_update: "+15m", unresolved_access: "none", within_minutes: 8 });
    check("E7/5: the " + scenario + " tabletop records responder fields within ten minutes", rec.responder_within_minutes <= 10 && !!rec.accountable_role && !!rec.containment, rec);
    check("E7/5: operational contact details stay private", rec.contact_details.includes("redacted"), rec);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
