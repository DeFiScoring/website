/* Paired baseline comparison rule (#251) on synthetic cohorts with stand-in
 * baselines (the real baseline functions are PR #317, session 10).
 * Standalone: `node test/baseline-comparison.mjs`.
 */
import fs from "node:fs";
import { sourceFiles } from "./lib/source-files.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fromRanking, scorePanel, concordance, compareToBaselines, outperformanceClaimAllowed, outperformanceClaim, COMPARISON_VERSION } from "../scripts/validation/baseline-comparison.mjs";
import { createView } from "../scripts/validation/as-of-view.mjs";
import { buildCohort, spec, day, BAD, NO_SUPPLY, SUBJECTS, reserveModel, standInBaselines } from "./fixtures/baseline-cohorts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const mk = standInBaselines;
const [liq, vol, cap] = mk();
const size = buildCohort("size");

// ── adapter ────────────────────────────────────────────────────────────────
const v50 = createView(size, day(50));
const r20 = cap.score(v50, NO_SUPPLY);
check("fromRanking: a subject the baseline abstained on comes back abstained with its reason", r20.abstained && r20.severity === null && r20.reason === "baseline_input_missing_or_stale", r20);
check("fromRanking: a ranked subject comes back with its severity", cap.score(v50, BAD[0]).severity === 100 && !cap.score(v50, BAD[0]).abstained);
let calls = 0;
const counted = fromRanking({ id: "c", version: "0", rank: () => { calls++; return { severity: new Map([[SUBJECTS[0], 1]]), abstained: new Map() }; } });
counted.score(v50, SUBJECTS[0]); counted.score(v50, SUBJECTS[1]);
check("fromRanking ranks the cohort once per decision date", calls === 1);
check("fromRanking does not reuse ranks from another archive view at the same date", (() => { counted.score(createView(buildCohort("composite"), day(50)), SUBJECTS[0]); return calls === 2; })());
check("fromRanking: a subject missing from both maps is an abstention, never last place", counted.score(v50, SUBJECTS[1]).abstained);

// ── panels are identical across models ─────────────────────────────────────
const s = spec();
const pm = scorePanel(size, s, reserveModel), pc = scorePanel(size, s, cap);
check("model and baseline panels share subjects, dates and outcome labels",
  pm.length === pc.length && pm.every((r, i) => r.subject === pc[i].subject && r.t === pc[i].t && r.event === pc[i].event));
check("the panel contains events and non-events", pm.some((r) => r.event) && pm.some((r) => !r.event));
check("abstentions are kept in the panel and excluded from the metric", pc.filter((r) => r.abstained).length === 2 * 25 && concordance(pc) !== null);

// ── the three ordered scenarios ────────────────────────────────────────────
const cmp = (scenario, opts = {}) => compareToBaselines(buildCohort(scenario), spec(), reserveModel, mk(), { resamples: 300, seed: 7, min_events: 2, min_subjects: 6, ...opts });
const by = (c, id) => c.cells[0].comparisons.find((x) => x.baseline === id);
const cSize = cmp("size"), cVol = cmp("volatility"), cComp = cmp("composite");
check("size-ordered fixture: market cap orders outcomes strongly (bad subjects outside the horizon count as non-events)", by(cSize, cap.id).baseline_concordance > 0.9, by(cSize, cap.id));
check("size-ordered fixture: the model shows no advantage over market cap and says so plainly",
  by(cSize, cap.id).advantage === false && /did not order outcomes better than the market_cap baseline/.test(by(cSize, cap.id).statement), by(cSize, cap.id));
check("volatility-ordered fixture: volatility orders outcomes strongly", by(cVol, vol.id).baseline_concordance > 0.9, by(cVol, vol.id));
check("volatility-ordered fixture: the model shows no advantage over volatility", by(cVol, vol.id).advantage === false);
check("composite fixture: the model beats all three baselines with intervals excluding zero",
  cComp.cells[0].comparisons.every((x) => x.advantage && x.interval.low > 0), cComp.cells[0].comparisons.map((x) => [x.baseline, x.model_concordance, x.baseline_concordance, x.interval.low]));
check("the comparison is paired: market-cap pairs exclude the two abstaining subjects",
  by(cComp, cap.id).paired_decisions === 18 * 25 && by(cComp, liq.id).paired_decisions === 20 * 25, [by(cComp, cap.id).paired_decisions, by(cComp, liq.id).paired_decisions]);
check("abstentions are reported per model", cComp.cells[0].counts.abstentions[cap.id] === 50 && cComp.cells[0].counts.abstentions[reserveModel.id] === 0, cComp.cells[0].counts);

// ── interval method and reproducibility ────────────────────────────────────
const iv = by(cComp, vol.id).interval;
check("the interval states its method, level, resamples and seed",
  /bootstrap over subjects/.test(iv.method) && iv.level === 0.95 && iv.resamples === 300 && iv.seed === 7 && iv.effective > 0, iv);
check("result carries format and comparison version", cComp.format === "baseline-comparison/1" && cComp.comparison_version === COMPARISON_VERSION);
check("the same seed reproduces the comparison exactly", JSON.stringify(cmp("composite")) === JSON.stringify(cComp));
check("interval low ≤ point estimate ≤ high", cComp.cells[0].comparisons.every((x) => x.interval.low <= x.difference + 1e-12 && x.difference <= x.interval.high + 1e-12));

// ── minimum counts ─────────────────────────────────────────────────────────
check("unset minimum counts give insufficient, not a comparison", cmp("composite", { min_events: null }).cells[0].status === "insufficient" && cmp("composite", { min_events: null }).cells[0].comparisons === null);
check("too few subjects gives insufficient", cmp("composite", { min_subjects: 50 }).cells[0].status === "insufficient");

// S28-F07/F08: unresolved horizons are not negatives; pair-specific minima use distinct events.
const late = spec({ folds: [{ id: "late", train: { start: day(0), end: day(24) }, test: { start: day(80), end: day(90) } }] });
const lateRows = scorePanel(size, late, reserveModel);
check("right-censored decisions are null, not negative, and excluded from concordance",
  lateRows.some((r) => r.event === null) && lateRows.filter((r) => Date.parse(r.t) + late.horizon_seconds * 1000 > Date.parse(late.data_range.end)).every((r) => r.event === null && r.event_ids.length === 0) &&
  concordance([{ severity: 10, abstained: false, event: true }, { severity: 11, abstained: false, event: null }]) === null);
const thinBaseline = { id: "test-thin", version: "0", score(view, subject) {
  return BAD.slice(1).includes(subject) ? { severity: null, abstained: true } : { severity: 1, abstained: false };
} };
const thinPair = compareToBaselines(size, s, reserveModel, [thinBaseline], { min_events: 2, min_subjects: 6, resamples: 20 }).cells[0];
check("many decisions cannot inflate a single paired event into passing minimums",
  thinPair.status === "insufficient" && thinPair.comparisons === null && thinPair.counts.events === 5 && thinPair.counts.paired[thinBaseline.id].events === 1);
check("a high distinct-event minimum fails despite repeated event-labelled decisions",
  cmp("composite", { min_events: 6 }).cells[0].status === "insufficient");
check("multiple outcomes on the same subject count separately using event identity", (() => {
  const multi = spec({ outcome: { definition_version: "test-two-events", label(_entries, subject) { return subject === BAD[0] ? [{ start: day(63), type: "a" }, { start: day(63), type: "b" }] : []; } } });
  const c = compareToBaselines(size, multi, reserveModel, [thinBaseline], { min_events: 2, min_subjects: 6, resamples: 20 }).cells[0];
  return c.counts.events === 2 && c.counts.paired[thinBaseline.id].events === 2 && c.status === "complete";
})());

{
  // A fitted model is scored with the parameters of its own fold, as the walk-forward run scores it.
  const seen = new Set();
  const fitted = { ...reserveModel, id: "fitted", fit: (view) => ({ cut: view.decision_time }), score(view, x, params) { seen.add(params?.cut); return reserveModel.score(view, x); } };
  scorePanel(size, s, fitted);
  check("a fitted model is compared with its fold's fitted parameters, not without them", seen.size === s.folds.length && s.folds.every((f) => seen.has(f.train.end)), [...seen]);
  const thin = cmp("composite", { min_events: null });
  check("an insufficient result still states the method, settings, minimums and baselines", /bootstrap over subjects/.test(thin.uncertainty.method) && thin.uncertainty.level === 0.95 && thin.minimums.min_events === null && thin.horizon_seconds === s.horizon_seconds && thin.data_range.end === s.data_range.end &&
    thin.baselines.map((b) => b.kind).join() === "liquidity,volatility,market_cap", thin);
}

// ── claims gate ────────────────────────────────────────────────────────────
check("outperformance may be claimed only where the comparison shows it",
  outperformanceClaimAllowed(cComp, cap.id) === true && outperformanceClaimAllowed(cSize, cap.id) === false && outperformanceClaimAllowed(cmp("composite", { min_events: null }), cap.id) === false);

// Copy also lives in scripts, data files and Worker-rendered text, so those are read too.
const pages = sourceFiles(root, [".md", ".html", ".js", ".json", ".yml"], ["docs", "test", "scripts", "migrations", "validation", "tools"])
  .map((f) => path.join(root, f));
const offenders = pages.map((p) => [p, outperformanceClaim(fs.readFileSync(p, "utf8"))]).filter(([, c]) => c);
for (const copy of ["Our model outperforms a market-cap baseline.", "It is more accurate than market capitalisation alone.", "Superior to simple volatility.", "Ratings that improve on every baseline.",
  "Beating the liquidity benchmark.", "A simple <b>baseline</b> was outperformed in every class.", "The model **beats** the\nmarket cap ranking.",
  "Our rating ranks risk better than size alone.", "It has a higher hit rate than market cap.", "Fewer misses than a volatility ranking."])
  check(`the copy scan catches: ${copy.replace(/\n/g, " ")}`, outperformanceClaim(copy) !== null);
for (const copy of ["Assets are ranked by market cap.", "The baseline is shown beside the model.", "Coverage is better than last month. Liquidity is listed below.", "More than ten assets are listed; market cap is shown for each."])
  check(`the copy scan ignores: ${copy}`, outperformanceClaim(copy) === null, outperformanceClaim(copy));
check(`no public page claims the model outperforms a baseline (${pages.length} pages scanned; no comparison report on real data exists)`, pages.length > 10 && offenders.length === 0, offenders);

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
