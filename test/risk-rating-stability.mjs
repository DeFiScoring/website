// Assurance X4 (#824): rating stability and cutoff sensitivity. Synthetic blinded pairs.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerStudy, thresholdSweep, invariance, missingEvidence, known621, correctionComparison, KNOWN_621 } from "../scripts/validation/rating-stability.mjs";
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
  const cmp = correctionComparison(heldout, model, looser);
  check("held-out cases are frozen (hashed) and before/after sensitivity is compared", /^sha256:/.test(cmp.frozen_hash) && cmp.changed === 1 && cmp.rows[0].changed);
  check("accept / revise / withhold is left to an independent decision", cmp.decision.state === "blocked_for_independent_reviewer");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
