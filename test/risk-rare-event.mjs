// Risk R13 (#772): rare-event validation harness. Synthetic frozen cohort.
import { cumulativeIncidence, labelObservation, leakageChecks, pairedScores, calibration, budgetMetrics, zeroEventStatement, gate, robustRanking, preRegister, decisionRecord, promotionAllowed, cohortDigest, registeredCalibration } from "../scripts/validation/rare-event.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
{
  const c = cumulativeIncidence([{ loss: "0.10", exit: "0.20" }, { loss: "0.05", exit: "0.05" }]);
  check("hazards 10%/20% then 5%/5% → 13.5% loss, 23.5% exit, 63% survival (exact)", c.loss === "27/200" && c.exit === "47/200" && c.survival === "63/100" && c.sums_to_one, c);
  // independent float replay
  let S = 1, L = 0, X = 0; for (const [l, x] of [[0.1, 0.2], [0.05, 0.05]]) { L += S * l; X += S * x; S *= 1 - l - x; }
  check("independent float replay agrees", Math.abs(L - 0.135) < 1e-12 && Math.abs(X - 0.235) < 1e-12 && Math.abs(S - 0.63) < 1e-12);
  let bad = 0;
  for (const h of [[{ loss: "0.7", exit: "0.4" }], [{ loss: "-0.1", exit: "0" }], [{ loss: "1.2", exit: "0" }]]) { try { cumulativeIncidence(h); } catch { bad++; } }
  check("invalid hazards fail (sum > 1, negative, > 1)", bad === 3);
}
{
  const cutoff = "2026-06-30T00:00:00Z";
  const L = (o) => labelObservation({ id: "o", group: "g", predicted_at: "2026-01-01T00:00:00Z", horizon_days: 30, observed_until: "2026-03-01T00:00:00Z", ...o }, { cutoff });
  check("a censored observation is never a clean non-event", L({ outcome: "censored" }).counts_as_non_event === false);
  check("an immature non-event is not counted", L({ outcome: "none", observed_until: "2026-01-10T00:00:00Z" }).label === "immature");
  check("a mature non-event counts", L({ outcome: "none" }).counts_as_non_event === true);
  check("a post-cutoff revision is flagged", L({ outcome: "loss", label_revised_at: "2026-07-05T00:00:00Z" }).label === "post_cutoff_revision");
}
{
  const o = (id, group, extra = {}) => ({ id, group, ...extra });
  const lk = leakageChecks({
    holdout: "f3",
    folds: [
      { id: "f1", cutoff: "2026-03-01T00:00:00Z", train: [o("a", "G1")], test: [o("b", "G2")] },
      { id: "f2", cutoff: "2026-06-01T00:00:00Z", train: [o("c", "G2"), o("d", "G3", { label_revised_at: "2026-06-10T00:00:00Z" })], test: [o("e", "G4")] },
    ],
    tuning_log: [{ fold: "f2", used: ["f1", "f3"] }],
    universe_by_fold: { f2: ["s1", "s2", "s3"] }, evaluated_by_fold: { f2: ["s1", "s2"] },
  });
  const kinds = new Set(lk.problems.map((p) => p.kind));
  check("detects an event group overlapping folds", kinds.has("event_group_across_folds"));
  check("detects a post-cutoff revision in training", kinds.has("post_cutoff_revision"));
  check("detects a disappearing asset", lk.problems.some((p) => p.kind === "disappearing_asset" && p.subject === "s3"));
  check("detects tuning on the holdout", kinds.has("tuning_on_holdout"));
  check("a clean split passes", leakageChecks({ holdout: "h", folds: [{ id: "f1", cutoff: "2026-03-01T00:00:00Z", train: [o("a", "G1")], test: [o("b", "G2")] }], universe_by_fold: { f1: ["s1"] }, evaluated_by_fold: { f1: ["s1"] } }).ok);
  check("without a decision-time universe survivorship is reported unchecked (#772 residual)", leakageChecks({ holdout: "h", folds: [] }).problems.some((p) => p.kind === "survivorship_unchecked"));
  const post = leakageChecks({ holdout: "h", universe_by_fold: {}, folds: [{ id: "f1", cutoff: "2026-06-01T00:00:00Z", train: [o("a", "G1", { predicted_at: "2026-05-01T00:00:00Z", features: [{ name: "post_mortem_flag", known_at: "2026-05-20T00:00:00Z" }, { name: "health", known_at: "2026-05-01T00:00:00Z" }] })], test: [] }] });
  check("a feature known after the prediction time is flagged (#772 residual)", post.problems.some((p) => p.kind === "feature_after_prediction" && p.feature === "post_mortem_flag") && !post.problems.some((p) => p.feature === "health"));
}
{
  const rows = [];
  for (let g = 0; g < 30; g++) for (let k = 0; k < 3; k++) { const y = g % 5 === 0 ? 1 : 0; rows.push({ group: "G" + g, y, p_model: y ? 0.6 : 0.1, p_base: 0.2 }); }
  const s = pairedScores(rows);
  check("paired Brier and log scores reported for model and baseline", s.brier_model < s.brier_base && s.log_model < s.log_base && Number.isFinite(s.log_model));
  check("uncertainty is by independent event group (30), not by row (90)", s.independent_groups === 30 && s.interval_by === "event_group" && s.brier_diff_interval[0] <= s.brier_diff && s.brier_diff <= s.brier_diff_interval[1], s);
  check("paired scores are reproducible with the same seed", JSON.stringify(pairedScores(rows)) === JSON.stringify(s));
  const cal = calibration(rows.map((r) => ({ p: r.p_model, y: r.y })));
  check("calibration bins report n, mean p and observed rate", cal.reduce((a, b) => a + b.n, 0) === 90 && cal[0].observed === 0);
  const bm = budgetMetrics([
    { id: "a", p: 0.9, y: 1, scored_at: "2026-01-01T00:00:00Z", event_at: "2026-01-04T00:00:00Z" },
    { id: "b", p: 0.8, y: 0, scored_at: "2026-01-01T00:00:00Z" },
    { id: "c", p: 0.1, y: 1, scored_at: "2026-01-01T00:00:00Z", event_at: "2026-01-02T00:00:00Z" },
    { id: "d", p: 0.5, y: 0, abstain: true, scored_at: "2026-01-01T00:00:00Z" },
  ], { budget: 2 });
  check("fixed review budget: lead time, false alarms, misses, abstention and coverage", bm.lead_time_days[0] === 3 && bm.false_alarms === 1 && bm.misses === 1 && bm.abstentions === 1 && bm.coverage === 0.75, bm);
  const bm2 = budgetMetrics([
    { id: "e1", p: 0.9, y: 1, scored_at: "2026-05-01T00:00:00Z", event_at: "2026-05-10T00:00:00Z" },
    { id: "e2", p: 0.8, y: 1, scored_at: "2026-05-12T00:00:00Z", event_at: "2026-05-10T00:00:00Z" },
    { id: "e3", p: null, y: 1, abstain: true, scored_at: "2026-05-01T00:00:00Z", event_at: "2026-05-10T00:00:00Z" },
    { id: "n1", p: 0.7, y: 0, scored_at: "2026-05-01T00:00:00Z" }, { id: "n2", p: 0.1, y: 0, scored_at: "2026-05-01T00:00:00Z" },
  ], { budget: 3 });
  check("an abstained event is a miss and rates use fixed denominators (#772 residual)", bm2.misses === 2 && bm2.abstained_events === 1 && bm2.denominators.events === 3 && bm2.miss_rate === 2 / 3 && bm2.false_alarm_rate === 1 / 3, bm2);
  check("a score made after its event is not a warning and has no lead time (#772 residual)", bm2.post_event_scores === 1 && bm2.lead_time_days.length === 1 && bm2.lead_time_days[0] === 9, bm2);
  const z = zeroEventStatement(150);
  check("zero events never entails a zero-risk claim (upper bound 3/n)", z.zero_risk_claim === false && z.upper_bound_95 === 0.02);
  check("too few independent episodes withholds", gate({ labelled: [{ label: "loss", group: "G1" }, { label: "loss", group: "G1" }], min_independent: 10 }).reasons.includes("insufficient_independent_episodes"));
  check("immature labels withhold", gate({ labelled: [{ label: "immature", group: "x" }], min_independent: 0 }).reasons.includes("immature_labels"));
}
{
  check("A=[10,20], B=[15,25]: order preserved despite overlapping ranges", robustRanking([10, 20], [15, 25]).robust && robustRanking([10, 20], [15, 25]).higher === "B");
  check("A=[10,30], B=[15,20]: order flips, no robust ranking", robustRanking([10, 30], [15, 20]).robust === false);
  const reg = preRegister({ endpoint: "liquidation_within_30d", baseline: "health_factor_rule", challengers: ["survival_cox_test"], eligibility_version: "elig_test_1", horizon_days: 30, decision_costs: { miss: 10, false_alarm: 1 }, registered_at: "2026-12-01T00:00:00Z", cohort_ids: ["o1", "o2", "o3"], calibration_rule: { method: "equal_width_bins", bins: 5 } });
  check("pre-registration is frozen and hashed", Object.isFrozen(reg) && /^sha256:/.test(reg.registration_hash));
  const dr = decisionRecord({ registration: reg, results: { brier_diff: -0.01 }, replay_hash: "sha256:replay", decision: "collect_more_evidence", rationale: "Too few independent episodes for a comparison.", cohort_ids: ["o3", "o1", "o2"] });
  check("decision record: collect more evidence, signature blocked for the owner", dr.decision === "collect_more_evidence" && dr.signature.state === "blocked_for_owner" && /^sha256:/.test(dr.record_hash));
  let threw = false; try { decisionRecord({ registration: reg, results: {}, replay_hash: "x", decision: "retain", rationale: "This model predicts losses.", cohort_ids: ["o1", "o2", "o3"] }); } catch { threw = true; }
  check("forward-looking rationale language is refused", threw);
  let trimmed = ""; try { decisionRecord({ registration: reg, results: {}, replay_hash: "x", decision: "collect_more_evidence", rationale: "Paired scores on the cohort.", cohort_ids: ["o1", "o2"] }); } catch (e) { trimmed = e.message; }
  check("results from a trimmed cohort are refused against the frozen registration (#772 residual)", /cohort_changed_after_registration/.test(trimmed) && reg.cohort_size === 3 && reg.cohort_digest === cohortDigest(["o2", "o3", "o1"]));
  let unfrozen = ""; try { preRegister({ endpoint: "x", baseline: "b", challengers: [], eligibility_version: "e", horizon_days: 30, decision_costs: {}, registered_at: "2026-12-01T00:00:00Z", calibration_rule: { method: "equal_width_bins", bins: 5 } }); } catch (e) { unfrozen = e.message; }
  check("a registration without a frozen cohort is refused (#772 residual)", /cohort_ids/.test(unfrozen), unfrozen);
  // Calibration rules are fixed in the registration before any challenger is compared.
  let noRule = ""; try { preRegister({ endpoint: "x", baseline: "b", challengers: ["c"], eligibility_version: "e", horizon_days: 30, decision_costs: {}, registered_at: "2026-12-01T00:00:00Z", cohort_ids: ["o1"] }); } catch (e) { noRule = e.message; }
  check("a registration without a calibration rule is refused", /calibration_rule_missing/.test(noRule), noRule);
  let badBins = ""; try { preRegister({ endpoint: "x", baseline: "b", challengers: ["c"], eligibility_version: "e", horizon_days: 30, decision_costs: {}, registered_at: "2026-12-01T00:00:00Z", cohort_ids: ["o1"], calibration_rule: { method: "equal_width_bins", bins: 1 } }); } catch (e) { badBins = e.message; }
  check("a degenerate calibration rule (one bin) is refused", /calibration_bins_invalid/.test(badBins), badBins);
  check("the registration hash covers the calibration rule", reg.calibration_rule.bins === 5 &&
    preRegister({ endpoint: "liquidation_within_30d", baseline: "health_factor_rule", challengers: ["survival_cox_test"], eligibility_version: "elig_test_1", horizon_days: 30, decision_costs: { miss: 10, false_alarm: 1 }, registered_at: "2026-12-01T00:00:00Z", cohort_ids: ["o1", "o2", "o3"], calibration_rule: { method: "equal_width_bins", bins: 10 } }).registration_hash !== reg.registration_hash);
  const calRows = [{ p: 0.1, y: 0 }, { p: 0.15, y: 0 }, { p: 0.9, y: 1 }];
  const regCal = registeredCalibration(reg, calRows);
  check("calibration under the registered rule uses its bins and carries its hash", regCal.bins.length === 5 && /^sha256:/.test(regCal.rule_hash));
  const okRec = decisionRecord({ registration: reg, results: { calibration: regCal }, replay_hash: "x", decision: "collect_more_evidence", rationale: "Paired scores on the cohort.", cohort_ids: ["o1", "o2", "o3"] });
  check("a decision on results calibrated under the registered rule is recorded", okRec.decision === "collect_more_evidence");
  const swapped = { ...regCal, rule: { method: "equal_width_bins", bins: 10 }, rule_hash: "sha256:other", bins: calibration(calRows, 10) };
  let changed = ""; try { decisionRecord({ registration: reg, results: { calibration: swapped }, replay_hash: "x", decision: "collect_more_evidence", rationale: "Paired scores on the cohort.", cohort_ids: ["o1", "o2", "o3"] }); } catch (e) { changed = e.message; }
  check("results calibrated under a rule chosen after registration are refused", /calibration_rule_changed_after_registration/.test(changed), changed);
  check("an uncalibrated wallet probability is never promoted", !promotionAllowed({ calibrated: false, gate_state: "reportable" }));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
