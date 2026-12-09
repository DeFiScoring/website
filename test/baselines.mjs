/* Baselines and paired comparison (#251) on synthetic cohorts.
 * Standalone: `node test/baselines.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { liquidityBaseline, volatilityBaseline, marketCapBaseline, scorePanel, concordance, compareToBaselines, outperformanceClaimAllowed, BASELINES_VERSION } from "../scripts/validation/baselines.mjs";
import { createView } from "../scripts/validation/as-of-view.mjs";
import { buildCohort, spec, day, DAY, UNIVERSE, BAD, NO_SUPPLY, STALE_SUPPLY, SUBJECTS, reserveModel } from "./fixtures/baseline-cohorts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const mk = () => [
  liquidityBaseline({ universe: UNIVERSE, trade_size_usd: 100000, max_age_seconds: 3 * DAY }),
  volatilityBaseline({ universe: UNIVERSE, window_days: 20, min_points: 15 }),
  marketCapBaseline({ universe: UNIVERSE, max_age_seconds: 3 * DAY }),
];
const [liq, vol, cap] = mk();

// ── definitions and versions ───────────────────────────────────────────────
check("each baseline is versioned from its definition and the module version",
  [liq, vol, cap].every((b) => b.version.startsWith(BASELINES_VERSION + "+") && b.params_hash.startsWith("sha256:")));
check("the same definition gives the same version", mk()[0].version === liq.version && mk()[2].version === cap.version);
check("changing the trade size changes the liquidity baseline version",
  liquidityBaseline({ universe: UNIVERSE, trade_size_usd: 1000000, max_age_seconds: 3 * DAY }).version !== liq.version);
check("changing the volatility window changes the version", volatilityBaseline({ universe: UNIVERSE, window_days: 30, min_points: 15 }).version !== vol.version);
check("the liquidity definition states the trade size and dataset", liq.definition.trade_size_usd === 100000 && liq.definition.dataset === "depth_usd_100000");

// ── abstention, not last place ─────────────────────────────────────────────
const size = buildCohort("size");
const v50 = createView(size, day(50));
const capNoSupply = mk()[2];
const r20 = capNoSupply.score(v50, NO_SUPPLY);
check("missing supply makes the market-cap baseline abstain with a reason", r20.abstained && r20.severity === null && r20.reason === "baseline_input_missing_or_stale", r20);
const r19 = capNoSupply.score(v50, STALE_SUPPLY);
check("stale supply (last seen day 5, max age 3 days) abstains too", r19.abstained && r19.severity === null, r19);
const ranked = SUBJECTS.filter((s) => s !== NO_SUPPLY && s !== STALE_SUPPLY).map((s) => capNoSupply.score(v50, s).severity);
check("abstainers are not ranked: the remaining 18 span 0–100", Math.min(...ranked) === 0 && Math.max(...ranked) === 100 && ranked.every((x) => Number.isInteger(x)), ranked);
check("the smallest cap gets the highest severity", capNoSupply.score(v50, BAD[0]).severity === 100);
const vMissingVol = createView(size, day(10));
check("thin price history makes the volatility baseline abstain", mk()[1].score(vMissingVol, SUBJECTS[0]).abstained);
check("the liquidity baseline still scores b20 (depth present) — inputs are per baseline", !mk()[0].score(v50, NO_SUPPLY).abstained);

// ── reads only through the as-of view ──────────────────────────────────────
const late = [...size, { kind: "observation", subject_id: SUBJECTS[10], source: "feed_a", dataset: "market_cap_usd", observed_at: day(49), ingested_at: day(80), value: 1, status: "restated", unit: "USD" }];
const sevBefore = mk()[2].score(createView(size, day(50)), SUBJECTS[10]).severity;
const sevLate = mk()[2].score(createView(late, day(50)), SUBJECTS[10]).severity;
check("a cap restatement ingested after the decision date is invisible to the baseline", sevBefore === sevLate, [sevBefore, sevLate]);
const touched = [];
const tv = createView(size, day(50), { touched });
mk()[1].score(tv, SUBJECTS[3]);
check("every entry a baseline reads passes the look-ahead guard", touched.length > 0 && touched.every((e) => Date.parse(e.ingested_at) <= Date.parse(day(50))));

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
check("the same seed reproduces the comparison exactly", JSON.stringify(cmp("composite")) === JSON.stringify(cComp));
check("interval low ≤ point estimate ≤ high", cComp.cells[0].comparisons.every((x) => x.interval.low <= x.difference + 1e-12 && x.difference <= x.interval.high + 1e-12));

// ── minimum counts ─────────────────────────────────────────────────────────
check("unset minimum counts give insufficient, not a comparison", cmp("composite", { min_events: null }).cells[0].status === "insufficient" && cmp("composite", { min_events: null }).cells[0].comparisons === null);
check("too few subjects gives insufficient", cmp("composite", { min_subjects: 50 }).cells[0].status === "insufficient");

// ── claims gate ────────────────────────────────────────────────────────────
check("outperformance may be claimed only where the comparison shows it",
  outperformanceClaimAllowed(cComp, cap.id) === true && outperformanceClaimAllowed(cSize, cap.id) === false && outperformanceClaimAllowed(cmp("composite", { min_events: null }), cap.id) === false);

const pages = [];
const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
  if (f.name.startsWith(".") || f.name.startsWith("_site") || ["node_modules", "docs", "test", "scripts", "worker", "migrations", "validation", "vendor"].includes(f.name)) continue;
  const p = path.join(dir, f.name);
  if (f.isDirectory()) walk(p); else if (/\.(md|html)$/.test(f.name)) pages.push(p);
} };
walk(root);
const claimRe = /\b(outperform\w*|beats?|better than)\b[^.]{0,80}\b(baseline|market[- ]cap|volatility|liquidity)\b/i;
const offenders = pages.filter((p) => claimRe.test(fs.readFileSync(p, "utf8")));
check(`no public page claims the model outperforms a baseline (${pages.length} pages scanned; no comparison report on real data exists)`, pages.length > 10 && offenders.length === 0, offenders);

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks passed`);
if (fails) process.exit(1);
