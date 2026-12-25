// #511 market tail-risk reference implementations on SYNTHETIC series with
// planted parameters. Checks recovery within stated tolerances, determinism,
// labelled figures, abstention and labelled fallback on short history, gap,
// stale and pegged handling, fit failure without a number, exceedance
// backtests (Kupiec, Christoffersen, McNeil–Frey) with counts-only cells, the
// comparison against the realized-volatility baseline, report language, and
// measured fit time and memory. No model is activated; no real data is used.
import {
  simulate, toEntries, tailRiskAt, fitGarch11, fitGjrT, fitGpd, thresholdStability, realizedVol, varEs,
  assertLabelled, UnlabelledFigureError, exceedanceBacktest, compareWithBaseline, resultHash, kupiec, christoffersen,
  mcneilFrey, studentSf, gpdVarEs,
  REFERENCE_PARAMS, REPORT_LANGUAGE, normInv,
} from "../scripts/validation/tail-risk.mjs";
import { lintReportText } from "../scripts/validation/walk-forward.mjs";
import { computeRecord, recordProblems, RECORD_PATH, ASSETS as COMPUTE_ASSETS } from "../scripts/validation/tail-risk-compute.mjs";
import fs from "node:fs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 500)));
}
const DAY = 86400000;
const lastTime = (entries) => entries.at(-1).observed_at;
const after = (t, d) => new Date(Date.parse(t) + d * DAY).toISOString();

// Planted parameters and tolerances (stated here, as the issue requires).
const P = {
  constant: { kind: "constant", sigma: 0.02 },
  garch: { kind: "garch", omega: 2e-6, alpha: 0.08, beta: 0.9 },
  gjr: { kind: "gjr_t", omega: 2e-6, alpha: 0.03, gamma: 0.1, beta: 0.9, nu: 6 },
  heavy: { kind: "student", scale: 0.02, nu: 4 }, // tail index ξ = 1/ν = 0.25
};
const TOL = { sigma_rel: 0.05, var99_rel: 0.1, alpha: 0.03, beta: 0.04, persistence: 0.02, gamma: 0.04, nu: 2, xi: 0.1 };

// --- recovery of planted parameters ----------------------------------------------------
{
  const r = simulate(P.constant, 2000, 5);
  const s = realizedVol(r).sigma;
  check(`constant volatility: realized σ within ${TOL.sigma_rel * 100}% of 0.02`, Math.abs(s / 0.02 - 1) <= TOL.sigma_rel, s);
  const v = varEs(r.map((x) => -x), 0.99).var, want = 0.02 * normInv(0.99);
  check(`constant volatility: historical 99% VaR within ${TOL.var99_rel * 100}% of σ·z`, Math.abs(v / want - 1) <= TOL.var99_rel, { v, want });
}
{
  const g = fitGarch11(simulate(P.garch, 4000, 7));
  check("clustered volatility: GARCH(1,1) converges", g.ok, g);
  check(`clustered volatility: α within ${TOL.alpha}, β within ${TOL.beta}, persistence within ${TOL.persistence}`,
    g.ok && Math.abs(g.params.alpha - 0.08) <= TOL.alpha && Math.abs(g.params.beta - 0.9) <= TOL.beta && Math.abs(g.params.persistence - 0.98) <= TOL.persistence, g.params);
}
{
  const g = fitGjrT(simulate(P.gjr, 4000, 11));
  check("asymmetric response: GJR-GARCH-t converges", g.ok, g);
  check(`asymmetric response: γ within ${TOL.gamma} of 0.10 and above α (negative returns raise volatility more)`,
    g.ok && Math.abs(g.params.gamma - 0.1) <= TOL.gamma && g.params.gamma > g.params.alpha, g.params);
  check(`asymmetric response: Student-t ν within ${TOL.nu} of 6`, g.ok && Math.abs(g.params.nu - 6) <= TOL.nu, g.params);
}
{
  const losses = simulate(P.heavy, 20000, 3).map((x) => -x);
  const g = fitGpd(losses, 0.95);
  check(`heavy tails: GPD ξ within ${TOL.xi} of the planted 0.25 and its 95% interval contains it`,
    g.ok && Math.abs(g.xi - 0.25) <= TOL.xi && g.ci95_xi[0] <= 0.25 && g.ci95_xi[1] >= 0.25, g);
  check("heavy tails: parameter uncertainty reported (se_ξ, se_β)", g.ok && g.se_xi > 0 && g.se_beta > 0);
  const st = thresholdStability(losses, REFERENCE_PARAMS.pot_threshold_quantiles, 0.95);
  check("heavy tails: threshold-stability diagnostic over 5 thresholds is stable", st.stable && st.rows.length === 5, st);
  const thin = thresholdStability(simulate(P.constant, 20000, 9).map((x) => -x), REFERENCE_PARAMS.pot_threshold_quantiles, 0.95);
  check("normal tails: fitted ξ is near 0 or below (no heavy tail invented)", thin.rows.every((r) => r.failed || r.xi < 0.1), thin.rows);
}

// --- full pipeline through the as-of view ----------------------------------------------
const long = toEntries("SYN-GARCH", simulate(P.garch, 1500, 21));
const asOf = after(lastTime(long), 0.5);
const full = tailRiskAt(long, { subject_id: "SYN-GARCH", as_of: asOf });
{
  const states = Object.fromEntries(Object.entries(full.methods).map(([k, v]) => [k, v.state]));
  check("1000-day window: every method assessed", Object.values(states).every((s) => s === "assessed"), states);
  const figs = Object.values(full.methods).flatMap((m) => m.figures || []);
  check(`every emitted figure carries horizon, level, method, window and data range (${figs.length} figures)`,
    figs.length > 0 && figs.every((f) => { try { assertLabelled(f); return true; } catch { return false; } }));
  check("ES ≥ VaR for every figure", figs.every((f) => f.es >= f.var), figs.filter((f) => f.es < f.var));
  let threw = null;
  try { assertLabelled({ method: "historical", level: 0.99, var: 0.04, es: 0.05, window_days: 1000 }); } catch (e) { threw = e; }
  check("a figure without horizon or data range is rejected", threw instanceof UnlabelledFigureError && threw.missing.includes("horizon_days") && threw.missing.includes("data_range"), threw?.missing);
  check("POT result shows threshold stability and ξ interval", !!full.methods.pot_gpd.threshold_stability && full.methods.pot_gpd.gpd.ci95_xi.length === 2);
}
{
  const again = tailRiskAt(long, { subject_id: "SYN-GARCH", as_of: asOf });
  const shuffled = long.slice().reverse();
  const rev = tailRiskAt(shuffled, { subject_id: "SYN-GARCH", as_of: asOf });
  check("deterministic: identical input → identical result hash", resultHash(full) === resultHash(again));
  check("deterministic: delivery order does not change the result hash", resultHash(full) === resultHash(rev));
  const restated = long.concat([{ ...long.at(-1), value: long.at(-1).value * 0.5, ingested_at: after(asOf, 1) }]);
  check("look-ahead: a restatement ingested after as_of does not change the result", resultHash(tailRiskAt(restated, { subject_id: "SYN-GARCH", as_of: asOf })) === resultHash(full));
}

// --- short history, gap, stale, pegged, failed fit ---------------------------------------
{
  const short = toEntries("SYN-SHORT", simulate(P.constant, 30, 31));
  const at = after(lastTime(short), 0.5);
  const o = tailRiskAt(short, { subject_id: "SYN-SHORT", as_of: at });
  const heavy = ["historical", "garch11", "gjr_garch_t", "fhs_garch11", "fhs_gjr_t", "pot_gpd", "fhs_ewma"];
  check("short history (30 returns): full-model methods abstain with their count and minimum",
    heavy.every((m) => o.methods[m].state === "insufficient_history" && o.methods[m].n_obs === 30 && o.methods[m].min_obs > 30), o.methods);
  check("short history: no full-model figure is emitted", heavy.every((m) => !o.methods[m].figures));
  const prior = { cohort: "synthetic-class-cohort", as_of: at, n_subjects: 12, by_level: { "0.975": { var: 0.06, es: 0.08 }, "0.99": { var: 0.08, es: 0.11 } } };
  const f = tailRiskAt(short, { subject_id: "SYN-SHORT", as_of: at, peer_prior: prior });
  const fb = f.methods.historical;
  check("short history with a peer prior: labelled fallback with low confidence, never 'assessed'",
    fb.state === "fallback_prior" && fb.confidence === "low" && fb.figures.every((x) => /fallback/.test(x.method)), fb);
  check("fallback lowers confidence, never severity: every figure ≥ both the prior and the asset's own robust estimate",
    fb.figures.every((x) => x.es >= x.prior_estimate.es && x.es >= x.own_estimate.es && x.var >= x.prior_estimate.var));
  check("GARCH-family methods never fall back to a number on short history", f.methods.garch11.state === "insufficient_history" && !f.methods.garch11.figures);
}
{
  const r = simulate(P.constant, 600, 41);
  const gap = toEntries("SYN-GAP", r, { skip: [300, 301, 302, 303, 304] });
  const o = tailRiskAt(gap, { subject_id: "SYN-GAP", as_of: after(lastTime(gap), 0.5) });
  check("series with a 6-day gap: withheld with reason gap_in_series and the gap listed",
    Object.values(o.methods).every((m) => m.state === "withheld" && m.reason === "gap_in_series") && o.series.gaps.length === 1, o.series);
  const stale = tailRiskAt(gap, { subject_id: "SYN-GAP", as_of: after(lastTime(gap), 10) });
  check("last price older than the staleness budget: stale_input, no figures", Object.values(stale.methods).every((m) => m.state === "stale_input" && !m.figures));
}
{
  const r = simulate({ kind: "constant", sigma: 0.001 }, 600, 51);
  const peg = toEntries("SYN-PEG", r, { p0: 1 });
  const o = tailRiskAt(peg, { subject_id: "SYN-PEG", as_of: after(lastTime(peg), 0.5) });
  check("pegged series: refused and routed to #189", Object.values(o.methods).every((m) => m.state === "withheld" && m.reason === "pegged_asset_routed_to_189"));
  const hinted = tailRiskAt(long, { subject_id: "SYN-GARCH", as_of: asOf, class_hint: "stablecoin" });
  check("stablecoin class hint: refused even when the series is not near 1", hinted.methods.historical.reason === "pegged_asset_routed_to_189");
}
{
  const flat = toEntries("SYN-FLAT", new Array(800).fill(0));
  const o = tailRiskAt(flat, { subject_id: "SYN-FLAT", as_of: after(lastTime(flat), 0.5), methods: ["garch11", "fhs_garch11"] });
  check("degenerate series: GARCH fit fails and yields no number", fitGarch11(new Array(800).fill(0)).ok === false && fitGjrT(new Array(800).fill(0)).ok === false
    && ["garch11", "fhs_garch11"].every((m) => o.methods[m].state === "withheld" && !o.methods[m].figures && !o.methods[m].params), o.methods);
}

// --- exceedance backtests and the baseline comparison -----------------------------------
const bt = {};
{
  const series = toEntries("SYN-BT", simulate(P.garch, 1400, 61));
  const dts = series.slice(-401).map((e) => after(e.observed_at, 0.5));
  const params = { ...REFERENCE_PARAMS, window_days: 500 };
  bt.cand = exceedanceBacktest(series, { subject_id: "SYN-BT", decision_times: dts, method: "fhs_ewma", level: 0.99, params });
  bt.base = exceedanceBacktest(series, { subject_id: "SYN-BT", decision_times: dts, method: "realized_vol", level: 0.99, params });
  check("backtest: 400 one-step decisions scored, none abstained", bt.cand.n === 400 && bt.cand.abstained === 0, bt.cand);
  check("backtest: Kupiec, Christoffersen and the McNeil–Frey ES test are reported",
    bt.cand.kupiec && bt.cand.christoffersen && bt.cand.es_backtest.name === "mcneil_frey_2000" && bt.cand.rate_ci95.length === 2);
  check("backtest: every decision is computed from its own as-of view (no look-ahead error thrown)", bt.cand.state === "assessed");
  const cmp = compareWithBaseline(bt.cand, bt.base);
  check("comparison with the realized-volatility baseline states both intervals and a verdict from the stated rule",
    ["better_calibrated_on_this_data", "no_demonstrated_improvement"].includes(cmp.verdict) && cmp.candidate.rate_ci95 && cmp.baseline.rate_ci95, cmp);
  console.log(`NOTE  synthetic comparison (fhs_ewma vs realized_vol, 99%, 400 days): ${cmp.verdict}; candidate ${bt.cand.exceedances}/${bt.cand.n} [${cmp.candidate.rate_ci95.map((x) => x.toFixed(4))}], baseline ${bt.base.exceedances}/${bt.base.n} [${cmp.baseline.rate_ci95.map((x) => x.toFixed(4))}]`);
  const same = compareWithBaseline(bt.base, bt.base);
  check("comparing the baseline with itself never claims improvement", same.verdict === "no_demonstrated_improvement");
  const few = exceedanceBacktest(series, { subject_id: "SYN-BT", decision_times: dts.slice(-60), method: "fhs_ewma", level: 0.99, params });
  check("cell below the minimum backtest length: counts only, no test statistic", few.state === "insufficient" && !few.kupiec && Number.isInteger(few.exceedances));
  check("insufficient cell makes the comparison insufficient, not a result", compareWithBaseline(few, bt.base).verdict === "insufficient");
  const k = kupiec([...new Array(990).fill(false), ...new Array(10).fill(true)], 0.99);
  check("Kupiec: exactly nominal exceedances give LR 0 and p = 1", Math.abs(k.lr) < 1e-9 && Math.abs(k.p_value - 1) < 1e-6, k);
  const k2 = kupiec([...new Array(970).fill(false), ...new Array(30).fill(true)], 0.99);
  check("Kupiec: three times nominal exceedances are rejected at 1%", k2.p_value < 0.01, k2);
}

// --- separate reference, ties, horizon (scripts/oracle/tail_risk_oracle.py, frozen) ---------
{
  const ref = JSON.parse(fs.readFileSync(new URL("./fixtures/tail-risk-oracle.json", import.meta.url), "utf8"));
  const num = (f) => { const [a, b = "1"] = f.split("/"); return Number(a) / Number(b); };
  const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
  const h = ref.historical.filter((c) => { const v = varEs(c.thousandths.map((x) => x / 1000), Number(c.level)); return !near(v.var, num(c.var), 1e-12) || !near(v.es, num(c.es), 1e-12); });
  check(`historical VaR and ES agree with exact fractions on ${ref.historical.length} samples, many with ties`, ref.historical.length === 60 && !h.length, h[0]?.level);
  check("Student t tail areas agree with numerical integration", ref.student_t.every((c) => near(studentSf(c.t, c.df), c.sf, 1e-9)));
  check("generalized Pareto VaR and ES agree with numerical integration", ref.gpd.every((c) => { const g = gpdVarEs(c, c.level); return near(g.var, c.var, 1e-8) && near(g.es, c.es, 1e-6); }),
    ref.gpd.map((c) => [c.xi, c.level, gpdVarEs(c, c.level).es, c.es]));
  check("Kupiec and Christoffersen ratios agree with the reference", ref.coverage.every((c) => {
    const hits = Array.from({ length: c.n }, (_, i) => c.hit_days.includes(i));
    const k = kupiec(hits, Number(c.level));
    return near(k.lr, c.kupiec_lr, 1e-8) && near(k.p_value, c.kupiec_p, 1e-6) && near(christoffersen(hits, Number(c.level)).lr_ind, c.independence_lr, 1e-8);
  }));

  const tied = varEs([...new Array(980).fill(0), ...new Array(20).fill(0.1)], 0.975);
  check("a price that rarely moves: 20 losses of 10% in 1000 days give ES(97.5%) = 8%, not 0.2%", tied.var === 0 && near(tied.es, 0.08, 1e-12), tied);

  const from = Date.parse("2020-01-01T00:00:00Z");
  const every = (hours, r, source = () => "synthetic") => { let p = 100; return [0, ...r].map((x, i) => { p *= Math.exp(x); const t = new Date(from + i * hours * 3600e3).toISOString();
    return { kind: "observation", subject_id: "SYN-I", source: source(i), dataset: "price", observed_at: t, ingested_at: t, value: p, status: "ok" }; }); };
  const run = (e, o = {}) => tailRiskAt(e, { subject_id: "SYN-I", as_of: after(lastTime(e), 0.1), ...o });
  const none = (o, reason) => Object.values(o.methods).every((m) => m.state === "withheld" && m.reason === reason && !m.figures);
  const r = simulate(P.constant, 1200, 71);
  check("hourly prices are refused, not read as daily returns", none(run(every(1, r)), "series_not_daily"));
  check("a price every second day is refused too; daily prices with one two-day step are used and the step is counted",
    none(run(every(48, r.slice(0, 400))), "series_not_daily") && (() => { const o = run(toEntries("SYN-I", r, { skip: [600] })); return o.series.state === "ok" && o.series.multi_day_returns === 1 && o.methods.historical.state === "assessed"; })());
  const mixed = every(24, r, (i) => (i % 2 ? "a" : "b"));
  check("two sources are never joined into one series; naming one is required", none(run(mixed), "source_not_chosen"));
  const flat = every(24, new Array(600).fill(0));
  check("a price that never changed gives no figure, not a loss of 0", none(run(flat), "price_never_changed"));
  const lateStart = run(every(24, [...new Array(30).fill(0), ...r.slice(0, 900)]), { methods: ["fhs_ewma", "historical"] });
  check("a filter with no variance at the start fails and gives no number; the plain historical figure stands",
    lateStart.methods.fhs_ewma.state === "fit_failed" && !lateStart.methods.fhs_ewma.figures && lateStart.methods.historical.state === "assessed", lateStart.methods.fhs_ewma);

  const weekly = r.map((_, i) => i).filter((i) => i > 100 && i % 7 === 0).map((i) => new Date(from + i * 864e5 + 36e5 * 12).toISOString());
  const w = exceedanceBacktest(toEntries("SYN-I", r), { subject_id: "SYN-I", decision_times: weekly, method: "realized_vol", level: 0.99, params: { ...REFERENCE_PARAMS, backtest_min_obs: 5 } });
  check("a week's loss is not scored against a one-day figure", w.n === 0 && w.state === "insufficient" && w.abstained_wrong_horizon === weekly.length - 1, w);

  const day = (loss, sigma = 0.01) => ({ loss, var: 0.03, es: 0.04, sigma });
  const three = mcneilFrey([day(0.05), day(0.055), day(0.06)]);
  check("ES backtest with three exceedances uses t with 2 degrees of freedom: p = 0.0176, not 0.0000001", near(three.t, 5.196152422706636, 1e-9) && Math.abs(three.p_value - 0.0175) < 5e-4, three);
  check("equal residuals, and days with no scale, give no test result", mcneilFrey([day(0.05), day(0.05)]).p_value === null && mcneilFrey([day(0.05), day(0.06, null)]).n === 1);

  const g = { ok: true, u: 0.03, xi: 0.1, beta: 0.01, n: 1000, n_exceed: 50 };
  check("a level below the fitted threshold has no figure, and neither has a tail with no finite mean",
    gpdVarEs(g, 0.9).var === null && gpdVarEs(g, 0.9).reason === "level_below_threshold" && gpdVarEs({ ...g, xi: 1 }, 0.99).es === null);
  const heavy = every(24, simulate({ kind: "student", nu: 4, scale: 0.02 }, 1100, 72));
  const low = run(heavy, { methods: ["pot_gpd"], params: { ...REFERENCE_PARAMS, levels: [0.9, 0.99] } }).methods.pot_gpd;
  check("tail fit: the refused level is listed with its reason", low.figures.length === 1 && low.levels_without_figure[0].level === 0.9 && low.levels_without_figure[0].reason === "level_below_threshold", low);
  const st = thresholdStability(simulate({ kind: "student", nu: 4, scale: 0.02 }, 1000, 73).map((x) => -x), [0.9, 0.95, 0.99], 0.95);
  check("a threshold that could not be fitted leaves stability open (null), never 'stable'", st.rows.some((x) => x.failed) && st.stable !== true, st);
}

// --- language ------------------------------------------------------------------------------
{
  const texts = [JSON.stringify(full), JSON.stringify(bt.cand), JSON.stringify(bt.base)];
  check("no output text trips the walk-forward language lint", lintReportText(texts).length === 0, lintReportText(texts));
  const low = texts.join(" ").toLowerCase();
  check("no output is described as a probability of loss or a forecast", REPORT_LANGUAGE.every((p) => !low.includes(p)), REPORT_LANGUAGE.filter((p) => low.includes(p)));
}

// --- compute note: measured fit time and memory per asset -----------------------------------
{
  const r = simulate(P.gjr, 1000, 71);
  const rows = [];
  for (const [name, fn] of [["garch11", fitGarch11], ["gjr_garch_t", fitGjrT], ["pot_gpd", (x) => fitGpd(x.map((v) => -v), 0.95)]]) {
    if (global.gc) global.gc();
    const t0 = performance.now();
    const out = fn(r);
    rows.push({ method: name, ok: out.ok, ms: +(performance.now() - t0).toFixed(1), peak_rss_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1) });
  }
  check("fit time and memory measured per asset for each fitted method (1000 returns)", rows.every((x) => Number.isFinite(x.ms) && x.peak_rss_mb > 0), rows);
  console.log("NOTE  compute per asset, 1000 returns, this machine: " + rows.map((x) => `${x.method} ${x.ms} ms, process peak RSS ${x.peak_rss_mb} MB`).join("; "));
}

// --- compute record (#511: fit time and memory per asset; the venue is named) ------------
{
  const rec = JSON.parse(fs.readFileSync(new URL("../" + RECORD_PATH, import.meta.url), "utf8"));
  check("compute record: every asset × method (and all methods) has fit time, allocated and retained heap, with runtime, date and venue", recordProblems(rec).length === 0, recordProblems(rec));
  check("compute record: the venue names Workers and the #202 row decision", /Workers/.test(rec.venue) && /#202/.test(rec.venue));
  check("compute record: a record without a venue or with a missing row is refused", recordProblems({ ...rec, venue: "" }).includes("venue_unnamed") && recordProblems({ ...rec, rows: rec.rows.slice(1) }).some((x) => x.startsWith("row_missing:")));
  check("compute record: measured without --expose-gc is refused as unreliable", recordProblems({ ...rec, runtime: { ...rec.runtime, gc_exposed: false } }).includes("gc_not_exposed"));
  const fresh = computeRecord({ runs: 1 });
  check("compute record: a fresh run assesses every method on every synthetic asset at 1000 returns", fresh.rows.filter((r) => r.method !== "all").every((r) => r.state === "assessed" && r.n_returns === 1000 && r.fit_ms_median > 0) && fresh.rows.length === COMPUTE_ASSETS.length * 10);
  check("compute note links the record", /tail-risk-compute\.json/.test(fs.readFileSync(new URL("../docs/models/market-tail-risk.md", import.meta.url), "utf8")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
