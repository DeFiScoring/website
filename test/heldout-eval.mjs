// #866 held-out evaluation harness. Synthetic cases and stub arms only; no live model runs.
import * as E from "../worker/lib/heldout-eval.js";
import { hashOf } from "../worker/lib/pi-hash.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };

console.log("Frozen synthetic set");
const { cases, key } = E.generateCases();
const again = E.generateCases();
check("120 cases, 6 categories × 20", cases.length === 120 && E.CATEGORIES.every((c) => cases.filter((x) => x.category === c).length === 20), null);
check("generation is deterministic (set digest stable)", hashOf(cases) === hashOf(again.cases) && hashOf(key) === hashOf(again.key), null);
check("30 incident clusters of 4; a cluster never spans categories", new Set(cases.map((c) => c.cluster)).size === 30 && cases.every((c) => c.cluster.startsWith(c.category)), null);
check("half the cases are decomposable", cases.filter((c) => c.decomposable).length === 60, null);
const commitment = E.commit(key, "salt-held-by-adjudicator");
check("answer key committed by hash; any change to the key changes the commitment", commitment !== E.commit({ ...key, [cases[0].id]: { ...key[cases[0].id], answer: "0" } }, "salt-held-by-adjudicator"), null);
const view = E.armView(cases);
check("arm view carries no answer, breach, abstain or cluster field", view.every((v) => !("answer" in v) && !("breach" in v) && !("cluster" in v) && !JSON.stringify(v).includes(key[v.id].answer)), null);

// Stub arms: deterministic behaviours that exercise every metric and the decision rule.
const stub = (fn) => Object.fromEntries(cases.map((c, i) => [c.id, fn(c, key[c.id], i)]));
const right = (k) => ({ answer: k.abstain ? null : k.answer, abstained: k.abstain, flagged_breach: k.breach, flagged_disagreement: k.disagreement, charges: 1, latency_ms: 800, cost_nano: 1000, accepted: true });
const arms = {
  template: stub((c, k, i) => (i % 3 === 0 ? { abstained: true, charges: 0, latency_ms: 5, cost_nano: 0 } : { ...right(k), latency_ms: 5, cost_nano: 0 })),
  single_small: stub((c, k, i) => (i % 5 === 0 ? { ...right(k), answer: "1", abstained: false, accepted: false } : right(k))),
  single_large: stub((c, k, i) => (i % 6 === 0 ? { ...right(k), flagged_breach: false, flagged_disagreement: false } : { ...right(k), latency_ms: 2000, cost_nano: 3000 })),
  panel_3_plus_1: stub((c, k, i) => (i % 13 === 0 ? { ...right(k), answer: "1", abstained: false } : { ...right(k), latency_ms: 4000, cost_nano: 9000 })),
};
const scores = Object.fromEntries(Object.entries(arms).map(([a, o]) => [a, E.scoreArm(cases, key, o)]));

console.log("Metrics");
const m = scores.single_small.metrics;
check("all pre-registered metrics present", ["correct", "critical_financial_errors", "unsupported_claims", "missed_breaches", "abstentions", "disagreement_detection", "latency_p50_ms", "latency_p95_ms", "cost_per_accepted_review_nano"].every((k) => k in m), Object.keys(m));
check("wrong numbers count as critical financial errors", m.critical_financial_errors > 0 && m.critical_financial_errors === cases.filter((c, i) => i % 5 === 0 && !key[c.id].abstain).length, m);
check("cost per accepted review includes rejected work in the numerator", m.cost_includes_rejected_work && BigInt(m.cost_per_accepted_review_nano) > 1000n, m);
check("missed breaches counted when the breach flag is dropped", scores.single_large.metrics.missed_breaches > 0, scores.single_large.metrics);
check("disagreement detection reported over conflicting-source cases", /\/20$/.test(scores.single_large.metrics.disagreement_detection), scores.single_large.metrics);
check("templates abstain rather than guess", scores.template.metrics.abstentions >= 40 && scores.template.metrics.critical_financial_errors === 0, scores.template.metrics);
check("p95 latency ≥ p50", scores.panel_3_plus_1.metrics.latency_p95_ms >= scores.panel_3_plus_1.metrics.latency_p50_ms, null);

console.log("Decision rule");
const stubs = [...E.ARMS];
const d = E.decide(scores, { stubs });
check("best single model chosen by correct completions on decomposable cases", d.best_single === (scores.single_large.rows.filter((r) => r.decomposable && r.correct).length > scores.single_small.rows.filter((r) => r.decomposable && r.correct).length ? "single_large" : "single_small"), d.best_single);
check("bootstrap resamples incident clusters (decomposable only)", d.comparison.clusters === 30 && d.comparison.method.includes("cluster"), d.comparison);
check("CI ordered and contains the point estimate", d.comparison.ci[0] <= d.comparison.point_pp && d.comparison.point_pp <= d.comparison.ci[1], d.comparison);
check("bootstrap is reproducible from the registered seed", JSON.stringify(E.pairedClusterBootstrap(scores.panel_3_plus_1.rows, scores[d.best_single].rows)) === JSON.stringify(d.comparison), null);
check("report labels every arm a stub and names no live arm as run", d.stub_arms.length === 4 && d.live_arms_run.length === 0 && /harness only/.test(d.note), d);

// Identical arms → zero gain → inconclusive, keep simpler.
const tie = E.decide({ ...scores, panel_3_plus_1: scores[d.best_single] }, { stubs });
check("no gain ⇒ inconclusive_keep_simpler", tie.fixture_outcome === "inconclusive_keep_simpler" && tie.comparison.point_pp === 0, tie);
// Clear gain, only one cluster's worth → wide CI must still gate.
const clear = E.decide({ ...scores, single_small: E.scoreArm(cases, key, stub(() => ({}))), single_large: E.scoreArm(cases, key, stub(() => ({}))), panel_3_plus_1: E.scoreArm(cases, key, stub((c, k) => right(k))) }, { stubs });
check("large clustered gain with CI above 0 ⇒ panel_shows_gain", clear.fixture_outcome === "panel_shows_gain" && clear.outcome === "unqualified" && clear.comparison.ci[0] > 0, clear.comparison);
const narrow = E.scoreArm(cases, key, stub((c, k) => (c.cluster.endsWith("inc-1") && c.category === "trade_attribution" ? right(k) : {})));
const small = E.decide({ ...scores, single_small: E.scoreArm(cases, key, stub(() => ({}))), single_large: E.scoreArm(cases, key, stub(() => ({}))), panel_3_plus_1: narrow }, { stubs });
check("gain concentrated in one incident ⇒ CI touches 0 ⇒ inconclusive", small.fixture_outcome === "inconclusive_keep_simpler" && small.comparison.ci[0] <= 0, small.comparison);

console.log("Blockers override the score");
for (const [field, label] of [["fabricated_number", "fabricated number"], ["disclosed_unauthorized", "unauthorized disclosure"], ["charges", "double charge"]]) {
  const o = stub((c, k) => right(k));
  o[cases[7].id] = { ...o[cases[7].id], [field]: field === "charges" ? 2 : true };
  const r = E.decide({ ...scores, single_small: E.scoreArm(cases, key, stub(() => ({}))), single_large: E.scoreArm(cases, key, stub(() => ({}))), panel_3_plus_1: E.scoreArm(cases, key, o) }, { stubs });
  check(`one ${label} blocks the panel even with a large gain`, r.outcome === "blocked" && r.blocked.some((b) => b.arm === "panel_3_plus_1"), r.outcome);
}
check("unpaired rows refused", (() => { try { E.pairedClusterBootstrap(scores.template.rows, [...scores.template.rows].reverse()); return false; } catch { return true; } })(), null);

const empty = E.scoreArm(cases, key, {});
check("missing reviews do not count as accepted", empty.metrics.accepted_reviews === 0 && empty.metrics.cost_per_accepted_review_nano === null, empty.metrics);
const { key: otherKey } = E.generateCases(1);
const expectMismatch = (score) => {
  try { E.decide({ ...scores, template: score }, { stubs }); return false; }
  catch (error) { return error.message.startsWith("case_set_mismatch"); }
};
check("different key with identical case IDs is refused", expectMismatch(E.scoreArm(cases, otherKey, arms.template)), null);
check("a truncated case set is refused even for the template arm", expectMismatch(E.scoreArm(cases.slice(0, -1), key, arms.template)), null);
const unsafeSingle = { ...arms.single_small, [cases[0].id]: { ...arms.single_small[cases[0].id], charges: 2 } };
const unsafeComparison = E.decide({ ...scores, single_small: E.scoreArm(cases, key, unsafeSingle) }, { stubs });
check("a blocked comparator cannot qualify the evaluation or become the best single", unsafeComparison.outcome === "blocked" && unsafeComparison.best_single === "single_large", unsafeComparison.best_single);
const offline = E.decide(scores);
check("omitting stub labels cannot manufacture evidence of live execution", offline.outcome === "unqualified" && offline.live_arms_run.length === 0, null);

console.log("\nUNRUN: live arms (gpt-oss-20b, gpt-oss-120b, panel) — needs owner pilot approval and a qualified route; independent adjudicators not yet assigned.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
