// Assurance X4 (#824): rating stability and cutoff sensitivity. Synthetic blinded pairs.
import { SHOCKS, NOT_APPLICABLE, SHOCK_RECORD, runShock, runShocks, renderShocks } from "../scripts/validation/shock-sensitivity.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerStudy, thresholdSweep, invariance, missingEvidence, known621, correctionComparison, freezeHeldout, decimalText, KNOWN_621 } from "../scripts/validation/rating-stability.mjs";
import { MODELS, THRESHOLDS, HELDOUT, RECORD, runStudy, renderRecord, compareCorrection } from "../scripts/validation/rating-stability-models.mjs";
import { compareShare } from "../worker/lib/risk/wallet-completeness.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}
// Synthetic class model: a hard contractual concentration limit (>80%) and an inferred
// age band (≥ 30 days of history scores higher). Inputs are blinded ids, raw units.
function model(x) {
  const missing = ["holding", "total", "age_days", "custody"].filter((k) => x[k] == null);
  if (missing.includes("holding") || missing.includes("total")) return { score: 0, review_action: "none", abstain: true, missing };
  const share = compareShare(BigInt(x.holding), BigInt(x.total), { num: 80, den: 100, op: "gt" });
  let score = 60;
  if (x.age_days != null && Number(x.age_days) >= 30) score += 10; // inferred band
  if (x.custody === "segregated") score += 5;
  if (share.result === "triggered") score -= 30; // hard contractual threshold: intentional discontinuity
  return { score, review_action: share.result === "triggered" ? "review" : "none", abstain: missing.length > 0, missing };
}
const reg = registerStudy({
  families: { concentration: { tolerance: 1, materiality: 5 }, history: { tolerance: 1, materiality: 5 } },
  baseline_model: "class_baseline_test_1",
  thresholds: [
    { id: "conc_gt_80", kind: "hard_contractual", family: "concentration", field: "holding", value: "80000", epsilon: "1", range: { low: "60000", high: "100000", step: "5000" } },
    { id: "age_ge_30", kind: "inferred_band", family: "history", field: "age_days", value: "30", epsilon: "1", range: { low: "0", high: "90", step: "10" } },
  ],
  discontinuities: [{ threshold: "conc_gt_80", rationale: "Mandate limit is contractual: a breach must change the review action at the exact boundary." }],
  registered_at: "2026-12-01T00:00:00Z",
  data_cutoff: "2026-11-30T00:00:00Z",
});
const base = { holding: "70000", total: "100000", age_days: "45", custody: "segregated" };
{
  check("registry is frozen and separates hard thresholds from inferred bands", Object.isFrozen(reg) && reg.thresholds.map((t) => t.kind).join() === "hard_contractual,inferred_band");
  let bad = false; try { registerStudy({ families: {}, thresholds: [{ id: "x", kind: "vibes" }] }); } catch { bad = true; }
  check("an unclassified threshold is refused", bad);
  const refuse = (o) => { try { registerStudy({ families: { f: { tolerance: 1 } }, baseline_model: "m", registered_at: "2026-12-01T00:00:00Z", data_cutoff: "2026-11-30T00:00:00Z", thresholds: [{ id: "t", kind: "inferred_band", family: "f", field: "x", value: "1", epsilon: "0.1", range: { low: "0", high: "2", step: "0.5" } }], ...o }); return false; } catch { return true; } };
  const tt = { id: "t", kind: "inferred_band", family: "f", field: "x", value: "1", epsilon: "0.1", range: { low: "0", high: "2", step: "0.5" } };
  check("the registration must state its data cutoff and sensitivity ranges (#824 residual)", !refuse({}) && refuse({ data_cutoff: undefined }) && refuse({ data_cutoff: "2026-12-02T00:00:00Z" })
    && refuse({ thresholds: [{ ...tt, range: undefined }] }) && refuse({ thresholds: [{ ...tt, epsilon: "0" }] }) && refuse({ thresholds: [{ ...tt, family: "nope" }] }) && refuse({ thresholds: [{ ...tt, range: { low: "2", high: "3", step: "1" } }] }));
  const sw = thresholdSweep(model, base, reg, { peers: [{ ...base, holding: "50000" }, { ...base, custody: "omnibus" }] });
  const c = sw.find((s) => s.threshold === "conc_gt_80");
  const c0 = () => c;
  check("each sweep reports its cutoff and the score range across the registered sensitivity range (#824 residual)", c0().data_cutoff === "2026-11-30T00:00:00Z" && c0().sensitivity.points === 9 && c0().sensitivity.score_min === 45 && c0().sensitivity.score_max === 75 && c0().sensitivity.review_actions.join() === "none,review", c0().sensitivity);
  check("both sides and the exact point are probed (79,999 / 80,000 / 80,001)", c.below.value === "79999" && c.at.value === "80000" && c.above.value === "80001");
  check("exact 80% does not trigger; just above does", c.at.review_action === "none" && c.above.review_action === "review");
  check("score, rank, review action and abstention changes are reported", c.changes.score === -30 && c.changes.rank > 0 && c.changes.review_action === true && c.changes.abstention === false, c.changes);
  check("the hard-threshold discontinuity is documented with its rationale", c.discontinuous && c.discontinuity_registered && /contractual/.test(c.rationale) && c.ok);
  const a = sw.find((s) => s.threshold === "age_ge_30");
  check("an unregistered inferred-band jump (10 > tolerance 1) is flagged, not accepted", a.discontinuous && !a.discontinuity_registered && !a.ok, a);
}
{
  const inv = invariance(model, base, [
    { id: "repeated_equivalent", apply: (x) => ({ ...x, holding: String(BigInt(x.holding) * 2n), total: String(BigInt(x.total) * 2n) }) },
    { id: "reordering", apply: (x) => Object.fromEntries(Object.entries(x).reverse()) },
    { id: "relabeling", apply: (x) => ({ ...x, id: "blinded_B" }) },
    { id: "unit_conversion_6_to_18_decimals", apply: (x) => ({ ...x, holding: String(BigInt(x.holding) * 10n ** 12n), total: String(BigInt(x.total) * 10n ** 12n) }) },
  ]);
  check("repeated equivalents, reordering, relabeling and unit conversion keep the conclusion", inv.every((r) => r.ok), inv);
  const near = invariance(model, { ...base, holding: "80000" }, [{ id: "unit_conversion_at_boundary", apply: (x) => ({ ...x, holding: String(BigInt(x.holding) * 10n ** 12n), total: String(BigInt(x.total) * 10n ** 12n) }) }]);
  check("unit conversion exactly at the boundary keeps the conclusion (no float drift)", near[0].ok);
  const miss = missingEvidence(model, base, ["holding", "age_days", "custody"]);
  check("missing material evidence always changes availability explicitly", miss.every((m) => m.ok), miss);
}
{
  const cases = await import(pathToFileURL(path.join(here, "../validation/fixtures/class-robustness/cases.mjs")).href);
  const mods = {
    stablecoin: await import(pathToFileURL(path.join(here, "../worker/lib/class-stablecoin.js")).href),
    rwa: await import(pathToFileURL(path.join(here, "../worker/lib/class-rwa.js")).href),
    common: await import(pathToFileURL(path.join(here, "../worker/lib/common-dimensions.js")).href),
  };
  const k = await known621(mods, cases);
  for (const r of k) check(`#621 case ${r.id} runs individually and holds`, r.ran && r.holds, r.failures);
  check("all nine #621 cases are listed", k.length === 9 && KNOWN_621.length === 9);
}
{
  const heldout = [{ id: "h1", input: { ...base, holding: "80000" } }, { id: "h2", input: { ...base, holding: "80001" } }, { id: "h3", input: { ...base, age_days: "29" } }];
  const looser = (x) => { const r = model(x); return x.holding === "80000" ? { ...r, review_action: "review" } : r; }; // proposed ≥ instead of >
  const frozen_hash = freezeHeldout(heldout);
  const cmp = correctionComparison(heldout, model, looser, { frozen_hash });
  const refused = (set, o) => { try { correctionComparison(set, model, looser, o); return false; } catch (e) { return /differ from the frozen set/.test(e.message); } };
  check("a held-out set edited after the freeze, or never frozen, is refused", refused(heldout.slice(1), { frozen_hash }) && refused(heldout, {}) && refused(heldout, undefined));
  const quieter = correctionComparison(heldout, model, (x) => ({ ...model(x), score: null, abstain: true }), { frozen_hash });
  check("a correction that turns a rating into an abstention counts as a change, with no score difference", quieter.changed === 3 && quieter.rows.every((r) => r.availability_changed && r.score_delta === null));
  check("held-out cases are frozen (hashed) and before/after sensitivity is compared", /^sha256:/.test(cmp.frozen_hash) && cmp.changed === 1 && cmp.rows[0].changed);
  check("accept / revise / withhold is left to an independent decision", cmp.decision.state === "blocked_for_independent_reviewer");
}
// ── what a sweep must not pass ──
{
  const t = { id: "t", kind: "inferred_band", family: "f", field: "a.0.x", value: "10", epsilon: "0.01", as: "number", range: { low: "9", high: "11", step: "0.5" } };
  const study = (over = {}) => registerStudy({ families: { f: { tolerance: 1 } }, baseline_model: "m", thresholds: [t], registered_at: "2026-12-01T00:00:00Z", data_cutoff: "2026-11-30T00:00:00Z", ...over });
  const sweep = (f) => thresholdSweep((d) => ({ score: 50, review_action: "none", abstain: false, ...f(d.a[0].x) }), { a: [{ x: 5 }] }, study(), { convert: { number: Number } })[0];
  check("a flat model passes, and the probes are decimals the model can read", sweep(() => ({})).ok && [sweep(() => ({})).below.value, sweep(() => ({})).above.value].join() === "9.99,10.01" && decimalText("2999/100") === "29.99");
  check("a jump only at the exact point is flagged, though both sides agree", !sweep((x) => ({ score: x === 10 ? 90 : 50 })).ok);
  check("a changed review action is flagged, though the score does not move", !sweep((x) => (x > 10 ? { review_action: "review" } : {})).ok);
  const gone = sweep((x) => (x > 10 ? { score: null, abstain: true } : {}));
  check("a rating that disappears is flagged, and its score change is null, not a number", !gone.ok && gone.changes.score === null && gone.above.rank === null && gone.sensitivity.score_min === 50, gone.changes);
  const throws = (over) => { try { study(over); return false; } catch { return true; } };
  check("a discontinuity without a rationale, or for no registered threshold, is refused", throws({ discontinuities: [{ threshold: "t", rationale: " " }] }) && throws({ discontinuities: [{ threshold: "other", rationale: "because" }] }));
}

// ── the models in this repository (synthetic fixtures) ──
{
  const s = runStudy();
  const committed = fs.readFileSync(path.join(here, "..", RECORD), "utf8");
  check(`real models: the committed record regenerates byte for byte (${Object.keys(s.models).length} models, ${THRESHOLDS.length} cut-offs)`, committed === renderRecord(), "run node scripts/validation/rating-stability-models.mjs --write");
  const all = Object.entries(s.models);
  check("real models: every clean case is rated", all.every(([, m]) => m.base.abstain === false && Number.isFinite(m.base.score)), all.map(([k, m]) => [k, m.base]));
  check("real models: reordering, relabelling, redelivery and unit changes keep the score, the band and availability", all.every(([, m]) => m.invariance.every((r) => r.ok)) && all.flatMap(([, m]) => m.invariance).length >= 20, all.map(([k, m]) => [k, m.invariance]));
  check("real models: removing any material fact makes the model abstain", all.every(([, m]) => m.missing.length && m.missing.every((r) => r.ok)), all.map(([k, m]) => [k, m.missing]));
  const sw = all.flatMap(([, m]) => m.sweeps);
  check("real models: every liquidation line and evidence-age limit is documented; every other jump is listed for an independent decision, none accepted",
    sw.filter((x) => x.kind !== "inferred_band").every((x) => x.ok && x.discontinuous) && sw.filter((x) => x.kind === "inferred_band" && x.discontinuous).map((x) => x.threshold).join() === s.unexplained_jumps.join() && s.decision.state === "blocked_for_independent_reviewer", s.unexplained_jumps);
  check("real models: a wallet exactly at health factor 1 is not under the liquidation penalty; just below it is",
    (({ at, below }) => at.review_action === "none" && below.review_action === "liquidation_penalty")(sw.find((x) => x.threshold === "wallet_loan_pillar.health_factor_1").probes));
  const same = compareCorrection({});
  check(`real models: the ${HELDOUT.length} held-out cases match their freeze, and no correction changes none of them`, same.changed === 0 && same.rows.length === HELDOUT.length);
  const softer = { ...MODELS.stablecoin_crypto, run: (d) => ({ ...MODELS.stablecoin_crypto.run(d), review_action: "changed" }) };
  const cmp = compareCorrection({ stablecoin_crypto: softer });
  check("real models: a correction to one model shows only in that model's held-out cases", cmp.changed === 4 && cmp.rows.filter((r) => r.changed).every((r) => r.id.startsWith("stablecoin_crypto.")), cmp.changed);
  let edited = false; try { compareCorrection({}, { cases: HELDOUT.slice(1) }); } catch { edited = true; }
  check("real models: a changed held-out list is refused", edited);
}

// ── market shocks (#250) ──
{
  const t = runShocks();
  check(`shocks: the recorded sensitivity table regenerates byte for byte (${SHOCKS.length} scenarios)`, fs.readFileSync(path.join(here, "..", SHOCK_RECORD), "utf8") === renderShocks(),
    "a model's sensitivity changed: review it, then run node scripts/validation/shock-sensitivity.mjs --write");
  check("shocks: no scenario improves a rating or brings back a withheld one", t.scenarios.every((x) => x.problems.length === 0), t.scenarios.filter((x) => x.problems.length));
  check("shocks: every scenario moves its model, so none passes by missing the input", t.scenarios.every((x) => x.total_move > 0), t.scenarios.filter((x) => !(x.total_move > 0)).map((x) => x.scenario));
  check("shocks: every model has a scenario or a stated reason for none", Object.keys(MODELS).every((m) => SHOCKS.some((x) => x.model === m) !== (m in NOT_APPLICABLE)));
  const toy = (f, over = {}) => runShock({ model: "toy", scenario: "s", unit: "u", sizes: [0, 1, 2, 3], apply: (d, x) => x, ...over }, { base: 0, run: f });
  const at = (list) => (x) => ({ score: list[x], review_action: "none" });
  check("shocks: a rating that improves is caught, for either direction of score", toy(at([10, 20, 15, 30])).problems.join() === "improved_at:2" && toy(at([90, 80, 85, 70]), { worse: -1 }).problems.join() === "improved_at:2");
  check("shocks: withholding is allowed, a rating that returns is caught", toy(at([10, 20, null, null])).problems.length === 0 && toy(at([10, 20, null, null])).withheld_from === 2 && toy(at([10, null, 40, 50])).problems.join() === "rating_returned_at:2");
  check("shocks: an unrated base case is caught", toy(at([null, null, null, null])).problems.join() === "base_not_rated");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
