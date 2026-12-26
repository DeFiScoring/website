/* Walk-forward harness (#248) on a synthetic pit-archive/1 fixture.
 * Standalone: `node test/walk-forward.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runWalkForward, reportVersion, lintReportText, LIMITATIONS, TAIL_LIMITATIONS, TAIL_FORMAT, canonical } from "../scripts/validation/walk-forward.mjs";
import { simulate, toEntries, REFERENCE_PARAMS } from "../scripts/validation/tail-risk.mjs";
import { createView } from "../scripts/validation/as-of-view.mjs";
import { buildCohort, spec as cohortSpec, standInBaselines, reserveModel } from "./fixtures/baseline-cohorts.mjs";
import { buildEntries, baseSpec, day, DAY, BAD, peggedModel, REGIMES, UNIVERSE } from "./fixtures/walk-forward-data.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const entries = buildEntries();

// ── baseline run ────────────────────────────────────────────────────────────
const r1 = runWalkForward(entries, baseSpec());
check("report has format, versions, data range and first archive date",
  r1.format === "walk-forward-report/1" && r1.report_version.startsWith("sha256:") && r1.first_archive_date === day(0) && r1.data_range.end === day(119));
check("folds are listed with per-class and per-regime cells", r1.folds.length === 2 && r1.folds.every((f) => f.cells.length >= 2), r1.folds.map((f) => f.cells.map((c) => c.class + "/" + c.regime)));
const allCells = r1.folds.flatMap((f) => f.cells);
check("every cell lists subject, decision and event counts", allCells.every((c) => ["subjects", "decisions", "events", "abstentions"].every((k) => Number.isInteger(c.counts[k]))));
check("cells below the minimum counts show insufficient and no metric",
  allCells.filter((c) => c.counts.events < 2 || c.counts.subjects < 6).every((c) => c.status === "insufficient" && c.metrics === null) &&
  allCells.some((c) => c.status === "insufficient"), allCells.map((c) => [c.class, c.regime, c.status, c.counts.events]));
const f1stable = r1.folds[0].cells.filter((c) => c.class === "stablecoin" && c.status === "complete");
check("a stablecoin cell in fold 1 is complete with lead-time distribution, misses and false alarms",
  f1stable.length >= 1 && f1stable.every((c) => c.metrics.lead_time_seconds && Number.isInteger(c.metrics.missed) && Number.isInteger(c.metrics.false_alarms)), f1stable);
check("both regimes occur in fold 1 (labels from data at decision time)", new Set(r1.folds[0].cells.map((c) => c.regime)).size === 2);
check("abstentions are counted separately (off-class subjects abstain)",
  r1.folds[0].counts.abstained > 0 && r1.folds[0].cells.filter((c) => c.class === "protocol_token").every((c) => c.counts.abstentions === c.counts.decisions));

// ── reproducibility ─────────────────────────────────────────────────────────
const r2 = runWalkForward(buildEntries(), baseSpec());
check("re-running the same model on the same export reproduces the report byte for byte", canonical(r1) === canonical(r2) && r1.content_hash === r2.content_hash);
const shuffled = buildEntries().reverse();
check("delivery order of the archive does not change the report", runWalkForward(shuffled, baseSpec()).content_hash === r1.content_hash);

// ── regime definitions frozen and versioned ─────────────────────────────────
let threw = null;
try { runWalkForward(entries, baseSpec({ regimes: { ...REGIMES, frozen: false } })); } catch (e) { threw = e; }
check("unfrozen regime definitions refuse to run", threw?.code === "invalid_spec");
const altRegimes = { ...REGIMES, classify(view, members) { return REGIMES.classify(view, members) === "stress" ? "stress" : "calm"; } };
check("changing the regime definition creates a new report version", reportVersion(baseSpec({ regimes: altRegimes })) !== r1.report_version);
check("changing the model params hash creates a new report version", reportVersion(baseSpec({ model: { ...peggedModel, params_hash: "sha256:other" } })) !== r1.report_version);

// A threshold the classifier closes over is invisible in its source text, so it is a stated parameter.
const refusal = (over, es = entries) => { try { runWalkForward(es, baseSpec(over)); return null; } catch (e) { return e; } };
check("regimes that state no parameters refuse to run", refusal({ regimes: { ...REGIMES, params: undefined } })?.code === "invalid_spec" && /regimes\.params/.test(refusal({ regimes: { ...REGIMES, params: undefined } }).message));
const tighter = { ...REGIMES, params: { ...REGIMES.params, share: 0.9 } };
check("changing only a regime threshold creates a new report version and reaches the classifier", reportVersion(baseSpec({ regimes: tighter })) !== r1.report_version &&
  runWalkForward(entries, baseSpec({ regimes: tighter })).folds[0].cells.filter((c) => c.regime === "stress").every((c) => c.counts.decisions === 0));

// ── every cell is listed ────────────────────────────────────────────────────
{
  const empties = (r) => r.folds.flatMap((f) => f.cells).filter((c) => c.counts.decisions === 0);
  const rt = runWalkForward(entries, baseSpec({ regimes: tighter })), zero = runWalkForward(entries, baseSpec({ regimes: tighter, min_events: 0, min_subjects: 0 }));
  check("each fold lists every class and regime, and an empty cell is insufficient with zero counts and no metric", rt.folds.every((f) => f.cells.length === 4) && empties(rt).length === 4 &&
    empties(rt).every((c) => c.regime === "stress" && c.status === "insufficient" && c.metrics === null && c.counts.subjects === 0 && c.counts.events === 0), rt.folds.map((f) => f.cells.map((c) => [c.class, c.regime, c.counts.decisions])));
  check("an empty cell stays insufficient when the minimums are zero", empties(zero).length === 4 && empties(zero).every((c) => c.status === "insufficient"));
}

// ── first archive date (#245) ───────────────────────────────────────────────
{
  const before = new Date(Date.parse(day(0)) - 1).toISOString();
  const e1 = refusal({ data_range: { start: before, end: day(119) } });
  check("a data range one millisecond before the first archive date is refused, naming both dates", e1?.code === "before_first_archive" && e1.message.includes(before) && e1.message.includes(day(0)), e1?.message);
  check("…as is a fold whose training starts before it; the first archive date itself is accepted", refusal({ folds: [{ ...baseSpec().folds[0], train: { start: day(-10), end: day(29) } }] })?.code === "before_first_archive" && refusal({}) === null);
  check("an empty archive is refused, not reported as a quiet period", refusal({}, [])?.code === "invalid_spec");
  check("the report states the rule", r1.limitations.some((t) => /before the first archive date/.test(t)));
}

// ── baselines in the report (#251) ──────────────────────────────────────────
{
  const cohort = buildCohort("composite"), three = standInBaselines(), opts = { resamples: 100, seed: 3 };
  const run = (over) => runWalkForward(cohort, cohortSpec({ comparison: opts, ...over }));
  const r = run({ baselines: three });
  check("a report carries the three baselines per class and regime, each with an interval, and the method and minimums", r.baselines.status === "compared" && r.publishable === true && r.baselines.cells.length === 1 &&
    r.baselines.cells[0].comparisons.length === 3 && r.baselines.cells[0].comparisons.every((c) => Number.isFinite(c.interval.low) && Number.isFinite(c.interval.high)) && r.baselines.uncertainty.resamples === 100 && r.baselines.minimums.min_events === 2);
  check("…and reproduces byte for byte", run({ baselines: standInBaselines() }).content_hash === r.content_hash);
  const none = run({});
  check("a report without them says so and is not publishable", none.baselines.status === "missing" && none.baselines.reason === "no_baseline_supplied" && none.publishable === false);
  check("a survivors-only report is never publishable", run({ baselines: three, survivorship: "survivors_only" }).publishable === false);
  const bad = (baselines) => { try { run({ baselines }); return null; } catch (e) { return e.code; } };
  check("two baselines, a repeated one, one without a version and one that shares the model's id are refused", [three.slice(0, 2), [...three, three[0]], [three[0], three[1], { ...three[2], version: "" }], [three[0], three[1], { ...three[2], id: reserveModel.id }]].every((b) => bad(b) === "invalid_spec"));
  const version = (baselines, comparison = opts) => reportVersion(cohortSpec({ baselines, comparison }));
  check("a new baseline version or a new resampling setting creates a new report version", version([three[0], three[1], { ...three[2], version: "standin-1" }]) !== r.report_version && version(three, { ...opts, seed: 4 }) !== r.report_version && version(three) === r.report_version);
}

// ── look-ahead guards ───────────────────────────────────────────────────────
const leakIdx = entries.findIndex((e) => e.dataset === "future_outcome");
const leakyModel = { ...peggedModel, id: "leaky", score(view, s) { view.entry(leakIdx); return peggedModel.score(view, s); } };
threw = null;
try { runWalkForward(entries, baseSpec({ model: leakyModel })); } catch (e) { threw = e; }
const leak = entries[leakIdx];
check("the planted-leak fixture fails the run", threw?.code === "look_ahead", threw?.message);
check("the error names the record and the times",
  threw?.message.includes(leak.subject_id) && threw.message.includes("future_outcome") && threw.message.includes(leak.ingested_at) && threw.message.includes("decision_time="), threw?.message);
check("through the as-of interface the leak is unreachable", createView(entries, day(55)).series(BAD[0], "future_outcome").length === 0 &&
  createView(entries, day(85)).series(BAD[0], "future_outcome").length > 0);
const peekingFit = { ...peggedModel, id: "peeking-fit", fit(view) { view.entry(entries.findIndex((e) => e.observed_at === day(40))); return {}; } };
threw = null;
try { runWalkForward(entries, baseSpec({ model: peekingFit })); } catch (e) { threw = e; }
check("a fit that reads past its fold's training end fails the run", threw?.code === "look_ahead" && threw.message.includes(`decision_time=${day(29)}`), threw?.message);
threw = null;
try { runWalkForward(entries, baseSpec({ embargo_seconds: 7 * DAY })); } catch (e) { threw = e; }
check("an embargo shorter than the outcome horizon is refused", threw?.code === "invalid_spec" && /embargo/.test(threw.message));
threw = null;
try { runWalkForward(entries, baseSpec({ folds: [{ id: "x", train: { start: day(0), end: day(50) }, test: { start: day(55), end: day(70) } }] })); } catch (e) { threw = e; }
check("a test window inside the embargo is refused", threw?.code === "invalid_spec");
const restated = [...entries, { ...entries.find((e) => e.subject_id === "ast_s01" && e.observed_at === day(50)), value: 0.5, ingested_at: day(100) }];
check("a later restatement does not change what a decision before it saw",
  createView(restated, day(51)).series("ast_s01", "price_usd", { since: day(50) })[0].value !== 0.5 &&
  createView(restated, day(101)).series("ast_s01", "price_usd", { since: day(50) })[0].value === 0.5);
{
  const one = { kind: "observation", subject_id: "ast_x", source: "s", dataset: "price_usd", observed_at: day(1), ingested_at: day(1), value: 1, status: "observed" };
  const codeOf = (f) => { try { return f(); } catch (e) { return e.code; } };
  check("an entry whose recorded time cannot be read is refused by the look-ahead guard",
    codeOf(() => createView([{ ...one, ingested_at: "unknown" }], day(9)).entry(0)) === "look_ahead" && codeOf(() => createView([{ ...one, observed_at: "unknown" }], day(9)).entry(0)) === "look_ahead");
  const two = [one, { ...one, value: 2 }];
  check("two values recorded for one point at the same moment are refused, whichever is listed first; a redelivery is not",
    [two, [...two].reverse()].every((l) => codeOf(() => createView(l, day(9)).series("ast_x", "price_usd")) === "ambiguous_restatement")
      && createView([one, { ...one }], day(9)).series("ast_x", "price_usd").length === 1);
  // Times are parsed once per text: neither a second read nor a changed entry may get past the guard.
  const moving = { ...one }, view = createView([moving, { ...one, ingested_at: "unknown" }], day(9));
  view.entry(0); moving.ingested_at = day(10);
  check("a time that changes after a first read is checked again, and an unreadable one is refused every time",
    codeOf(() => view.entry(0)) === "look_ahead" && [1, 1, 1].every((n) => codeOf(() => view.entry(n)) === "look_ahead"));
}

// ── survivorship ────────────────────────────────────────────────────────────
check("fold 1 includes the subjects that were later delisted, and counts them", r1.folds[0].counts.subjects_later_ended === BAD.length);
check("a delisted subject leaves the universe from its end date", r1.folds[1].cells.every((c) => c.counts.subjects_later_ended === 0) &&
  createView(entries, day(76)).cohort(UNIVERSE).ended.length === BAD.length);
const surv = runWalkForward(entries, baseSpec({ survivorship: "survivors_only" }));
const events = (r) => r.folds[0].cells.reduce((n, c) => n + c.counts.events, 0);
check("a survivors-only run gives a visibly different result", surv.content_hash !== r1.content_hash && events(surv) < events(r1), { archived: events(r1), survivors: events(surv) });
check("the survivors-only run is labelled as such", surv.survivorship === "survivors_only" && r1.survivorship === "archived_membership");

// S28-F05, F06, F09: abstention does not erase outcomes; folds do not overlap.
const allAbstain = { ...peggedModel, id: "all-abstain", score() { return { severity: null, abstained: true }; } };
const withheld = runWalkForward(entries, baseSpec({ model: allAbstain }));
check("abstention leaves event attribution unchanged and all complete cells miss every event",
  withheld.folds.every((f, i) => f.cells.every((c, j) => c.counts.events === r1.folds[i].cells[j].counts.events &&
    c.counts.abstentions === c.counts.decisions && (c.status !== "complete" || c.metrics.missed === c.counts.events))));
const invalidScore = { ...peggedModel, id: "invalid-score", score() { return { severity: NaN, abstained: false }; } };
check("non-finite severity without abstention flag is still withheld",
  runWalkForward(entries, baseSpec({ model: invalidScore })).folds.every((f) => f.counts.abstained === f.counts.decisions));
const overlap = baseSpec({ folds: [baseSpec().folds[0], { ...baseSpec().folds[1], test: { start: day(74), end: day(104) } }] });
for (const fn of [() => runWalkForward(entries, overlap), () => reportVersion(overlap)]) {
  let err; try { fn(); } catch (e) { err = e; }
  check("inclusive shared endpoint is refused as an overlap", err?.code === "invalid_spec" && /overlapping/.test(err.message));
}

// ── report language ─────────────────────────────────────────────────────────
check("the report's limitations pass the banned-phrase lint", lintReportText(LIMITATIONS).length === 0);
check("the lint catches forward-looking and accuracy claims",
  new Set(lintReportText(["This model will predict depegs.", "Guaranteed early warning.", "Ensures safety."]).map((h) => h.text)).size === 3);
const src = ["scripts/validation/walk-forward.mjs", "scripts/validation/as-of-view.mjs"].map((p) => fs.readFileSync(path.join(root, p), "utf8")).join("\n");
check("the harness makes no network calls", !/\bfetch\(|https?:\/\//.test(src));

// ── tail-risk / exceedance block (#511), all data SYNTHETIC ─────────────────
// Pinned before the tail block existed: with the option off the report bytes are unchanged.
// Pinned again for outcomes 0.1.3-draft; with the version string put back, the earlier hashes return.
check("option off: harness v0.2.0 has pinned hashes and no tail block",
  r1.content_hash === "sha256:ccdec3dae8b703c5a71922698fffe0d1e3121f5af09f58eb1bff46b4f24b7b08" &&
  r1.report_version === "sha256:2c1778707dbe5204e98ebdefd0e71efe9bbc7b6ed913f6ea8f5207a7d1a0fab0" && !Object.keys(r1).includes("tail_risk") && r1.folds.every((f) => !Object.keys(f).includes("tail_risk")),
  { content_hash: r1.content_hash, report_version: r1.report_version });
// Synthetic GARCH series (seeded) ending on the last fixture day, long enough for the historical method's 250-return minimum.
// Observed at 12:00 so each decision (00:00) has a distinct realized next-day loss to score.
const TAIL_DAYS = 1300;
const synthTail = () => toEntries("syn_tail_1", simulate({ kind: "garch", omega: 2e-6, alpha: 0.08, beta: 0.9 }, TAIL_DAYS, 17),
  { start: new Date(Date.parse(day(118, 12)) - TAIL_DAYS * DAY * 1000).toISOString(), dataset: "price_usd", source: "synthetic" });
// Fixture-only backtest minimum so a 30-day fold can be assessed; the reference value (250) is pending baseline measurement.
const FIXTURE_TAIL_PARAMS = { ...REFERENCE_PARAMS, backtest_min_obs: 25 };
const tailSpec = (over = {}) => baseSpec({ tail_risk: { subjects: ["syn_tail_1", "ast_t01", "ast_s01"], method: "historical", level: 0.99, dataset: "price_usd", params: FIXTURE_TAIL_PARAMS, ...over } });
const tailEntries = [...entries, ...synthTail()];
const rt = runWalkForward(tailEntries, tailSpec());
const sub = (r, f, s) => r.folds[f].tail_risk.subjects.find((x) => x.subject_id === s);
check("option on: each fold carries a walk-forward-tail/1 block; the report format stays walk-forward-report/1 (additive)",
  rt.format === "walk-forward-report/1" && rt.folds.every((f) => f.tail_risk?.format === TAIL_FORMAT && f.tail_risk.as_of === f.test.end) && rt.tail_risk?.format === TAIL_FORMAT);
check("option on: the class/regime cells are unchanged; the report version and content hash change",
  canonical(rt.folds.map((f) => f.cells)) === canonical(runWalkForward(tailEntries, baseSpec()).folds.map((f) => f.cells)) &&
  rt.report_version !== r1.report_version && rt.content_hash !== r1.content_hash);
const a = sub(rt, 0, "syn_tail_1");
check("assessed subject: horizon, level, method, sample size and Kupiec/Christoffersen results are carried",
  a.status === "assessed" && a.horizon_days === 1 && a.level === 0.99 && a.method === "historical" && a.sample_size === 29 &&
  Number.isFinite(a.kupiec.lr) && Number.isFinite(a.kupiec.p_value) && Number.isFinite(a.christoffersen.p_ind) && Number.isFinite(a.christoffersen.p_cc) &&
  Number.isInteger(a.exceedances) && a.rate_ci95.length === 2, a);
const shortSub = sub(rt, 0, "ast_t01");
check("short history: the subject abstains with the tail-risk short-history reason, its count and minimum, and no test statistic",
  shortSub.status === "abstained" && shortSub.abstention.state === "insufficient_history" && shortSub.abstention.n_obs === 44 && shortSub.abstention.min_obs === REFERENCE_PARAMS.min_obs.historical &&
  shortSub.kupiec === null && shortSub.christoffersen === null, shortSub);
check("pegged subject: withheld and routed to #189, no test statistic", sub(rt, 0, "ast_s01").abstention?.reason === "pegged_asset_routed_to_189" && sub(rt, 0, "ast_s01").kupiec === null);
const refParams = runWalkForward(tailEntries, tailSpec({ params: undefined, subjects: ["syn_tail_1"] }));
check("below the reference backtest minimum: abstained with reason below_backtest_min_obs and counts only",
  sub(refParams, 0, "syn_tail_1").status === "abstained" && sub(refParams, 0, "syn_tail_1").abstention.reason === "below_backtest_min_obs" &&
  sub(refParams, 0, "syn_tail_1").sample_size === 29 && sub(refParams, 0, "syn_tail_1").kupiec === null);
check("option on: a rerun, and a reversed delivery order, reproduce the report byte for byte",
  runWalkForward([...entries, ...synthTail()], tailSpec()).content_hash === rt.content_hash && runWalkForward([...tailEntries].reverse(), tailSpec()).content_hash === rt.content_hash);
{
  const last = synthTail().find((e) => e.observed_at === day(60, 12));
  const late = [...tailEntries, { ...last, value: last.value * 0.2, ingested_at: day(80) }];                       // restated after fold 1's as-of
  const after = [...tailEntries.filter((e) => !(e.subject_id === "syn_tail_1" && e.observed_at === day(76, 12))), { ...last, observed_at: day(76, 12), ingested_at: day(76, 13), value: last.value * 0.2 }]; // observed after fold 1's as-of
  const f1 = (r) => canonical(r.folds[0].tail_risk);
  check("point in time: data ingested or observed after a fold's as-of (its test end) does not change that fold's tail block",
    f1(runWalkForward(late, tailSpec())) === f1(rt) && f1(runWalkForward(after, tailSpec())) === f1(rt));
  const d90 = synthTail().find((e) => e.observed_at === day(90, 12));
  const shock = [...tailEntries.filter((e) => e !== d90 && !(e.subject_id === "syn_tail_1" && e.observed_at === day(90, 12))), { ...d90, value: d90.value * 0.5 }];
  const rs = runWalkForward(shock, tailSpec());
  check("point in time: a loss known inside fold 2's window changes fold 2's exceedances and leaves fold 1 unchanged",
    sub(rs, 1, "syn_tail_1").exceedances === sub(rt, 1, "syn_tail_1").exceedances + 1 && f1(rs) === f1(rt), [sub(rs, 1, "syn_tail_1"), sub(rt, 1, "syn_tail_1")]);
}
threw = null;
try { runWalkForward(entries, baseSpec({ tail_risk: { subjects: [], method: "nope", level: 2 } })); } catch (e) { threw = e; }
check("an invalid tail_risk spec is refused", threw?.code === "invalid_spec" && /tail_risk/.test(threw.message), threw?.message);
check("tail block text and limitations pass the banned-phrase lint",
  lintReportText([...TAIL_LIMITATIONS, rt.folds[0].tail_risk.basis]).length === 0);

// ── warning_rule.min_severity: finite or null, never Infinity (#248 finding) ──
for (const bad of [Infinity, -Infinity, NaN]) {
  threw = null;
  try { reportVersion(baseSpec({ warning_rule: { min_severity: bad, dedupe_seconds: 7 * DAY } })); } catch (e) { threw = e; }
  const t1 = threw;
  threw = null;
  try { runWalkForward(entries, baseSpec({ warning_rule: { min_severity: bad, dedupe_seconds: 7 * DAY } })); } catch (e) { threw = e; }
  check(`min_severity ${bad} is refused with a clear invalid_spec error (reportVersion and run)`,
    t1?.code === "invalid_spec" && /finite number, or null/.test(t1.message) && threw?.code === "invalid_spec", [t1?.message, threw?.message]);
}
{
  const spec = baseSpec({ warning_rule: { min_severity: null, dedupe_seconds: 7 * DAY } });
  const rn = runWalkForward(entries, spec);
  const cellsN = rn.folds.flatMap((f) => f.cells);
  check("min_severity null: the run issues no warnings and is reproducible",
    cellsN.every((c) => c.counts.warnings === 0) && runWalkForward(entries, spec).content_hash === rn.content_hash && rn.report_version !== r1.report_version);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
