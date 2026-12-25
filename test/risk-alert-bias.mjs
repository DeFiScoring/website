// Risk R14 (#773): alert follow-up bias and value of more evidence. Synthetic cases only.
import { researchRecord, outcomeClass, independentCorroboration, maskEvidence, runPolicy, matchedCoverage, compareAtMatchedCoverage, netValue, ACTIONS } from "../scripts/validation/alert-bias.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const cutoff = "2026-06-30T00:00:00Z";
{
  const intervention = outcomeClass({ decision: "warn", action: "intervened", outcome: "none", outcome_observed_at: "2026-05-01T00:00:00Z" }, { cutoff });
  const unacted = outcomeClass({ decision: "warn", action: "none", outcome: "event", outcome_observed_at: "2026-05-01T00:00:00Z" }, { cutoff });
  const unobserved = outcomeClass({ decision: "clear", action: "none", outcome: null }, { cutoff });
  const late = outcomeClass({ decision: "clear", outcome: "event", outcome_at_cutoff: "none", label_revised_at: "2026-07-10T00:00:00Z", outcome_observed_at: "2026-07-10T00:00:00Z" }, { cutoff });
  check("reviewed intervention → prevented_unobservable, not a true negative", intervention.label === "prevented_unobservable" && !intervention.true_negative);
  check("unacted warning keeps its observed outcome", unacted.label === "event");
  check("unobserved outcome is never a true negative", unobserved.label === "unobserved" && !unobserved.true_negative);
  check("late revision is flagged and the cutoff label used", late.late_revision && late.label === "none" && !late.true_negative);
  check("a clear decision with an observed non-event is a true negative", outcomeClass({ decision: "clear", action: "none", outcome: "none", frozen_at: "2026-04-01T00:00:00Z", horizon_days: 30, outcome_observed_at: "2026-05-01T00:00:00Z" }, { cutoff }).true_negative);
  const clean = { decision: "clear", action: "none", outcome: "none", frozen_at: "2026-04-01T00:00:00Z", horizon_days: 30, outcome_observed_at: "2026-05-01T00:00:00Z" };
  const cls = (x) => outcomeClass({ ...clean, ...x }, { cutoff });
  const acted = ACTIONS.filter((a) => a !== "none").map((action) => cls({ action }));
  check("every action after an alert, not only a review, makes a non-event prevented_unobservable", acted.length === 6 && acted.every((r) => r.label === "prevented_unobservable" && !r.true_negative), acted);
  check("an unlisted action also counts as an action", cls({ action: "called_the_desk" }).label === "prevented_unobservable");
  check("an unrecorded action is unknown, not a true negative", cls({ action: undefined }).label === "action_unknown" && !cls({ action: undefined }).true_negative);
  check("the exact end of the horizon is mature; one second earlier is not", cls({}).true_negative && cls({ outcome_observed_at: "2026-04-30T23:59:59Z" }).label === "immature");
  check("a horizon that cannot be placed in time is immature, never a true negative", ["frozen_at", "horizon_days"].every((k) => cls({ [k]: undefined }).label === "immature"));
  check("an outcome seen after the cutoff, or at an unreadable time, is unobserved", cls({ outcome_observed_at: "2026-07-01T00:00:00Z" }).label === "unobserved" && cls({ outcome_observed_at: "soon" }).label === "unobserved");
  check("a revision with an unreadable date is treated as late", cls({ label_revised_at: "later", outcome_at_cutoff: "event" }).late_revision === true);
}
{
  check("records outside the allow-list are refused", researchRecord({ case_id: "c1", wallet: "x" }).error === "field_not_allowed");
  check("an address-shaped value is refused", researchRecord({ case_id: "0x" + "ab".repeat(20) }).error === "address_like_value");
  check("a minimal synthetic record passes and is frozen", researchRecord({ case_id: "c1", arm: "shadow", decision: "warn", difficulty: 0.3 }).ok);
  check("a late-revision record can be stored with its label at the cutoff", researchRecord({ case_id: "c1", outcome: "event", outcome_at_cutoff: "none", label_revised_at: "2026-07-10T00:00:00Z" }).ok);
  // Each value is synthetic: repeated characters and reserved domains.
  const personal = { "20-byte hex without 0x": "ab".repeat(20), "base58 address shape": "A".repeat(32), "name service entry": "someone.example", email: "someone@example.com", "free text": "called the desk about this" };
  for (const [what, v] of Object.entries(personal)) {
    const inId = researchRecord({ case_id: v }), inAction = researchRecord({ case_id: "c1", action: v }), inEvidence = researchRecord({ case_id: "c1", evidence: [{ upstream: [v], at: "2026-03-01T00:00:00Z", value: 1 }] });
    check(`${what} is refused as an id, an action and an evidence source, and the refusal does not repeat it`, [inId, inAction, inEvidence].every((r) => !r.ok && !JSON.stringify(r).includes(v)), [inId, inAction, inEvidence]);
  }
  check("an evidence key outside the nested allow-list is refused", researchRecord({ case_id: "c1", evidence: [{ upstream: ["oracle_A"], at: "2026-03-01T00:00:00Z", value: 1, comment: 1 }] }).fields[0] === "evidence[0].field_not_allowed");
  check("evidence values must be numbers or null", !researchRecord({ case_id: "c1", evidence: [{ value: "text" }] }).ok && !researchRecord({ case_id: "c1", evidence: { a: 1 } }).ok);
  check("an extra observation sharing an upstream source is not independent", !independentCorroboration({ upstream: ["oracle_A", "indexer_1"] }, { upstream: ["indexer_1"] }).independent);
  check("a disjoint upstream is independent", independentCorroboration({ upstream: ["oracle_A"] }, { upstream: ["oracle_B"] }).independent);
}
// Frozen synthetic cases.
const cases = [];
for (let i = 0; i < 40; i++) {
  const hard = i % 4 === 0;
  cases.push({
    case_id: "c" + i, difficulty: hard ? 0.9 : 0.2,
    risk_low: hard ? 0.2 : (i % 5 === 0 ? 0.7 : 0.05), risk_high: hard ? 0.8 : (i % 5 === 0 ? 0.9 : 0.15),
    truth: i % 10 === 0 ? "unknown" : (i % 5 === 0 || (hard && i % 8 === 0)) ? "event" : "none",
    evidence: [{ upstream: ["oracle_A"], at: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00Z`, value: 1 }],
    second: i % 3 === 0 ? { upstream: ["oracle_A"], risk: 0.1 } : { upstream: ["oracle_B"], risk: hard ? (i % 8 === 0 ? 0.7 : 0.1) : (i % 5 === 0 ? 0.8 : 0.1) },
  });
}
{
  const opts = { threshold: 0.5, budget: 8, cost_per_observation: 1 };
  const w = runPolicy(cases, "withhold", opts), c = runPolicy(cases, "conservative", opts), s = runPolicy(cases, "second_obs", opts);
  const keys = ["false_reassurance", "unnecessary_warnings", "decision_reversals", "follow_up_loss", "unresolved_outcomes", "evidence_cost", "coverage"];
  check("each policy reports every metric", [w, c, s].every((x) => keys.every((k) => k in x)), { w, c, s });
  check("withholding selects into easier cases and is flagged", w.selection_into_easier_cases && w.coverage < 1, w);
  check("conservative bounds: no false reassurance but more unnecessary warnings", c.false_reassurance === 0 && c.unnecessary_warnings > s.unnecessary_warnings, { c, s });
  check("second observation costs evidence and causes reversals", s.evidence_cost > 0 && s.decision_reversals > 0, s);
  check("a fixed review budget causes measurable follow-up loss", c.follow_up_loss > 0);
  check("unknown outcomes stay unresolved rather than counted", c.unresolved_outcomes > 0);
  check("coverage is matched (or flagged) before comparing", matchedCoverage({ conservative: c, second_obs: s }).comparable && !matchedCoverage({ withhold: w, conservative: c }).comparable);
  // Matched coverage: the same cases for every policy.
  const m = compareAtMatchedCoverage(cases, opts), P = m.policies;
  const both = cases.filter((x) => x.risk_low >= 0.5 || x.risk_high < 0.5); // by hand: withhold decides these, the other two decide all
  check("matched coverage keeps exactly the cases every policy decided, and scores each policy on them", m.comparable && m.matched_cases === both.length && m.matched_coverage === both.length / cases.length &&
    Object.values(P).every((x) => x.coverage === 1), { m: m.matched_cases, hand: both.length });
  check("…coverage before matching is still reported, and dropping the harder cases is flagged", m.coverage_before_matching.withhold < 1 && m.coverage_before_matching.conservative === 1 && m.selection_into_easier_cases);
  const hand = both.filter((x) => x.truth !== "unknown"), handWarn = hand.filter((x) => x.truth === "none" && x.risk_high >= 0.5).length, handClear = hand.filter((x) => x.truth === "event" && x.risk_high < 0.5).length;
  check("…counts equal a count made without the harness", P.conservative.unnecessary_warnings === handWarn && P.conservative.false_reassurance === handClear &&
    P.conservative.denominators.events === hand.filter((x) => x.truth === "event").length, { c: P.conservative, handWarn, handClear });
  check("…the budget is applied again to the matched cases", P.conservative.follow_up_loss === Math.max(0, both.filter((x) => x.risk_high >= 0.5).length - opts.budget));
  check("…each rate has an interval that contains it, with its method and seed", Object.values(P).every((x) => Object.values(x.rates).every((r) => r.value != null && r.interval[0] <= r.value && r.value <= r.interval[1])) &&
    m.uncertainty.seed === 11 && m.uncertainty.resamples === 400, P.second_obs.rates);
  check("…and the comparison is reproducible", JSON.stringify(compareAtMatchedCoverage(cases, opts)) === JSON.stringify(m));
  const none = compareAtMatchedCoverage(cases.map((x) => ({ ...x, evidence: [{ ...x.evidence[0], value: null }] })), opts);
  check("when one policy abstains on every case there is no comparison", none.comparable === false && none.policies === null && none.reason === "no_case_decided_by_every_policy", none);
  const refuses = (fn) => { try { fn(); return false; } catch { return true; } };
  check("a case carrying an address-shaped id, an unlisted field or a repeated id is refused before any policy runs", refuses(() => runPolicy([{ ...cases[0], case_id: "ab".repeat(20) }], "withhold", opts)) &&
    refuses(() => runPolicy([{ ...cases[0], owner: "x" }], "withhold", opts)) && refuses(() => runPolicy([cases[0], cases[0]], "withhold", opts)) && refuses(() => runPolicy(cases, "no_such_policy", opts)));
  const iso = maskEvidence(cases, { mode: "isolated", rate: 0.25 });
  const cor = maskEvidence(cases, { mode: "correlated", source: "oracle_A", from: "2026-03-10T00:00:00Z", to: "2026-03-20T00:00:00Z" });
  const nIso = iso.filter((x) => x.evidence[0].value == null).length, nCor = cor.filter((x) => x.evidence[0].value == null).length;
  check("isolated and correlated-outage masks both apply", nIso > 0 && nCor > 0 && cor.filter((x) => x.evidence[0].value == null).every((x) => x.evidence[0].masked === "correlated"), { nIso, nCor });
  const wCor = runPolicy(cor, "withhold", opts);
  check("a correlated outage lowers withholding coverage", wCor.coverage < w.coverage);
  const nv = netValue({ summary_a: c, summary_b: s, cost_miss: 10, cost_false_alarm: 1, threshold: 0.5, unresolved_counterfactuals: ["prevented events under intervention", "unobserved outcomes c0,c10,c20,c30"] });
  check("net value records the threshold, the counterfactuals and a reproducible hash", nv.threshold === 0.5 && nv.unresolved_counterfactuals.length === 2 && nv.caveat && /^sha256:/.test(nv.conclusion_hash));
  check("…and is deterministic", netValue({ summary_a: c, summary_b: s, cost_miss: 10, cost_false_alarm: 1, threshold: 0.5, unresolved_counterfactuals: ["prevented events under intervention", "unobserved outcomes c0,c10,c20,c30"] }).conclusion_hash === nv.conclusion_hash);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
