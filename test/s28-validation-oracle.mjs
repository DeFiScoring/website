/* Independent oracle for the validation math (DFS-20261218-S28).
 * Standalone: `node test/s28-validation-oracle.mjs`; `--write` regenerates
 * docs/verification/s28/evidence-records.json from what this run observes.
 *
 * Part 1, differential agreement: seeded random cases inside the domain
 * where the specifications are unambiguous. Production and oracle must agree
 * exactly; any disagreement is a FAIL.
 *
 * Part 2, divergences: targeted cases where production departs from the
 * written spec. Each one is pinned to its committed evidence record. While the
 * observed behaviour matches the record the check passes. A fix, or a new
 * regression, changes what is observed and fails the check until the record
 * is updated in the same PR. No finding is silently "fixed" or lost.
 *
 * Synthetic data only, no network. Nothing under test is modified.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { warningMetrics, labelPegLoss, labelDrawdown, labelLiquidityShock, dedupeWarnings } from "../scripts/validation/outcomes.mjs";
import { concordance, scorePanel, compareToBaselines } from "../scripts/validation/baseline-comparison.mjs";
import { runWalkForward } from "../scripts/validation/walk-forward.mjs";
import { createView } from "../scripts/validation/as-of-view.mjs";
import { spearman, volatilityBaseline, DESCRIPTORS } from "../validation/lib/baselines.js";
import { admit, buildArchive } from "../validation/lib/pit-archive.js";
import { generateScenario, SCENARIOS, SOURCES, UNIVERSE as BL_UNIVERSE, DECISION_TIME } from "../validation/fixtures/baselines/generate.mjs";
import { buildEntries, baseSpec, peggedModel, classOf, REGIMES, BAD, UNIVERSE, day, DAY } from "./fixtures/walk-forward-data.mjs";
import {
  rankSumConcordance, spearmanOracle, warningMetricsOracle, dedupeOracle, pegLossOracle, drawdownOracle,
  liquidityShockOracle, volatilityOracle, attributeEventsOracle, xorshift,
} from "../validation/independent/s28/oracle.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECORD = path.join(root, "docs/verification/s28/evidence-records.json");
const WRITE = process.argv.includes("--write");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const close = (a, b, eps = 1e-12) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) <= eps);
const H = 3600 * 1000;
const T0 = Date.UTC(2026, 0, 1);
const isoh = (h) => new Date(T0 + h * H).toISOString();

// ═════════════════════════ Part 1: differential agreement ═════════════════════

// 1. Concordance (pairwise loop) vs rank-sum identity, with ties and abstentions.
{
  const rnd = xorshift(28001);
  let bad = 0, n = 0, firstBad = null;
  for (let c = 0; c < 600; c++) {
    const rows = [];
    const len = 2 + Math.floor(rnd() * 40);
    for (let i = 0; i < len; i++) rows.push({ abstained: rnd() < 0.15, event: rnd() < 0.3, severity: Math.floor(rnd() * 6) });
    const live = rows.filter((r) => !r.abstained);
    const o = rankSumConcordance(live.filter((r) => r.event).map((r) => r.severity), live.filter((r) => !r.event).map((r) => r.severity));
    const p = concordance(rows);
    n++;
    if (!close(o, p)) { bad++; firstBad ??= { rows, o, p }; }
  }
  check(`concordance agrees with the rank-sum identity on ${n} seeded cases (ties ½, abstentions excluded)`, bad === 0, firstBad);
}

// 2. Spearman (production returns 0 for a constant side; oracle returns null).
{
  const rnd = xorshift(28002);
  let bad = 0, firstBad = null;
  for (let c = 0; c < 400; c++) {
    const len = 3 + Math.floor(rnd() * 37);
    const xs = Array.from({ length: len }, () => Math.floor(rnd() * 8));
    const ys = Array.from({ length: len }, () => (rnd() < 0.5 ? Math.floor(rnd() * 8) : rnd()));
    const o = spearmanOracle(xs, ys) ?? 0;
    const p = spearman(xs, ys);
    if (!close(o, p, 1e-12)) { bad++; firstBad ??= { xs, ys, o, p }; }
  }
  check("Spearman agrees with Pearson-on-mid-ranks on 400 seeded cases with ties", bad === 0, firstBad);
}

// 3. Deduplication and warning metrics, inside the unambiguous domain
//    (no event before coverage start; late warnings attached per the code reading A1).
{
  const rnd = xorshift(28003);
  let bad = 0, firstBad = null, cases = 0, warned = 0, missed = 0, fa = 0, cens = 0;
  for (let c = 0; c < 800; c++) {
    const subjects = ["a", "b", "c", "d"].slice(0, 1 + Math.floor(rnd() * 4));
    const span = 400;
    const warnings = [], events = [];
    for (const s of subjects) {
      const nw = Math.floor(rnd() * 8), ne = Math.floor(rnd() * 3);
      for (let i = 0; i < nw; i++) warnings.push({ subject: s, t: isoh(Math.floor(rnd() * span)) });
      for (let i = 0; i < ne; i++) events.push({ subject: s, type: "peg_loss", start: isoh(Math.floor(rnd() * span)) });
    }
    const horizon_seconds = (12 + Math.floor(rnd() * 60)) * 3600;
    const dedupe_seconds = rnd() < 0.5 ? 0 : (1 + Math.floor(rnd() * 30)) * 3600;
    const data_range = { start: isoh(0), end: isoh(span - Math.floor(rnd() * 80)) };
    const p = warningMetrics({ warnings, events, horizon_seconds, dedupe_seconds, data_range, min_events: 0 });
    const o = warningMetricsOracle({ warnings, events, horizon_seconds, dedupe_seconds, data_range });
    const pd = dedupeWarnings(warnings, dedupe_seconds).map((w) => `${w.subject}@${Date.parse(w.t)}`).sort();
    const od = dedupeOracle(warnings, dedupe_seconds).map((w) => `${w.subject}@${w.t}`).sort();
    const pl = p.missed.filter((m) => m.late_warning).length;
    const same =
      JSON.stringify(pd) === JSON.stringify(od) &&
      ["events", "warned", "missed", "warnings", "false_alarms", "censored_warnings"].every((k) => p.counts[k] === o.counts[k]) &&
      pl === o.counts.late &&
      (o.lead_time_seconds === null ? p.counts.warned === 0
        : ["n", "min", "p25", "median", "p75", "max"].every((k) => close(p.lead_time_seconds[k], o.lead_time_seconds[k], 1e-9)));
    cases++; warned += o.counts.warned; missed += o.counts.missed; fa += o.counts.false_alarms; cens += o.counts.censored_warnings;
    if (!same) { bad++; firstBad ??= { warnings, events, horizon_seconds, dedupe_seconds, data_range, p: { counts: p.counts, lead: p.lead_time_seconds, pl }, o }; }
  }
  check(`dedupe, lead-time quartiles, missed, late, false alarms and censoring agree on ${cases} seeded cells`, bad === 0, firstBad);
  check("the seeded cells exercise every outcome branch (warned, missed, false alarm, censored)", warned > 0 && missed > 0 && fa > 0 && cens > 0, { warned, missed, fa, cens });
}

// 4. Labelling on finite series (no unavailable or non-numeric readings).
{
  const rnd = xorshift(28004);
  let badP = 0, badD = 0, badL = 0, fp = null, fd = null, fl = null, evP = 0, evD = 0, evL = 0;
  for (let c = 0; c < 400; c++) {
    const len = 5 + Math.floor(rnd() * 60);
    let price = 1, depth = 1e6;
    const peg = [], px = [], dep = [];
    let h = 0;
    for (let i = 0; i < len; i++) {
      h += 1 + Math.floor(rnd() * 6);
      price = rnd() < 0.2 ? 1 + (rnd() - 0.5) * 0.2 : 1 + (rnd() - 0.5) * 0.01;
      peg.push({ t: isoh(h), price: Number(price.toFixed(5)) });
      px.push({ t: isoh(h), price: Number((50 * (1 + (rnd() - 0.55) * 0.3) * (1 + i / 50)).toFixed(4)) });
      depth = Math.max(1, depth * (1 + (rnd() - 0.5) * 0.8));
      dep.push({ t: isoh(h), depth: Math.round(depth), status: "observed" });
    }
    const pegArgs = { deviation: 0.03, min_duration_seconds: (rnd() < 0.5 ? 0 : 6) * 3600, max_gap_seconds: rnd() < 0.5 ? Infinity : 4 * 3600 };
    const P = labelPegLoss(peg, pegArgs).map(({ start, end }) => ({ start, end })), PO = pegLossOracle(peg, pegArgs);
    const dArgs = { decline: 0.2, window_seconds: (6 + Math.floor(rnd() * 48)) * 3600 };
    const D = labelDrawdown(px, dArgs).map(({ start, end, max_decline }) => ({ start, end, max_decline })), DO = drawdownOracle(px, dArgs);
    const lArgs = { drop: 0.4, window_seconds: (6 + Math.floor(rnd() * 48)) * 3600 };
    const L = labelLiquidityShock(dep, lArgs).map(({ start, end }) => ({ start, end })), LO = liquidityShockOracle(dep, lArgs);
    evP += PO.length; evD += DO.length; evL += LO.length;
    if (JSON.stringify(P) !== JSON.stringify(PO)) { badP++; fp ??= { peg, pegArgs, P, PO }; }
    if (JSON.stringify(D) !== JSON.stringify(DO)) { badD++; fd ??= { px, dArgs, D, DO }; }
    if (JSON.stringify(L) !== JSON.stringify(LO)) { badL++; fl ??= { dep, lArgs, L, LO }; }
  }
  check("peg-loss labelling agrees on 400 seeded finite series (with and without a gap limit)", badP === 0 && evP > 0, fp ?? { evP });
  check("drawdown labelling (window peak, run boundaries, max decline) agrees on 400 seeded series", badD === 0 && evD > 0, fd ?? { evD });
  check("liquidity-shock labelling agrees on 400 seeded finite depth series", badL === 0 && evL > 0, fl ?? { evL });
}

// 5. Volatility baseline recomputed from raw deliveries (Welford vs two-pass).
{
  let checked = 0, bad = 0, firstBad = null, rankBad = 0, abstainBad = 0;
  const desc = DESCRIPTORS.volatility;
  const minReturns = Math.max(2, Math.ceil(desc.input.min_return_share * desc.input.window_days));
  for (const sc of SCENARIOS) {
    const f = generateScenario(sc);
    const archive = buildArchive(f.deliveries.map((d) => admit(d, { licences: SOURCES })));
    const out = volatilityBaseline(archive, { universe: BL_UNIVERSE, decision_time: DECISION_TIME });
    const oracle = new Map();
    for (const r of out.ranked) {
      const o = volatilityOracle(f.deliveries, r.subject_id, { decision_time: DECISION_TIME, window_days: desc.input.window_days, dataset: desc.input.dataset });
      oracle.set(r.subject_id, o.sd);
      checked++;
      if (!(o.returns >= minReturns) || !close(o.sd, r.value, 1e-10)) { bad++; firstBad ??= { sc, r, o }; }
    }
    // Competition ranks must follow the oracle's descending s.d.
    for (const a of out.ranked) for (const b of out.ranked) if (oracle.get(a.subject_id) > oracle.get(b.subject_id) + 1e-10 && !(a.rank < b.rank)) rankBad++;
    for (const a of out.abstained.filter((x) => x.reason === "insufficient_returns")) {
      const o = volatilityOracle(f.deliveries, a.subject_id, { decision_time: DECISION_TIME, window_days: desc.input.window_days, dataset: desc.input.dataset });
      if (o.returns >= minReturns) abstainBad++;
    }
  }
  check(`volatility baseline s.d. matches an independent Welford recomputation for ${checked} ranked subjects across ${SCENARIOS.length} scenarios`, bad === 0 && checked > 100, firstBad);
  check("volatility ranks follow the oracle's ordering; every insufficient_returns abstention is below the oracle's return minimum", rankBad === 0 && abstainBad === 0, { rankBad, abstainBad });
}

// 6. Walk-forward event attribution for a model that does not abstain on its class.
const entries = buildEntries();
function decisionsFor(spec, model, foldIndex) {
  const f = spec.folds[foldIndex];
  const out = [];
  for (let D = Date.parse(f.test.start); D <= Date.parse(f.test.end); D += spec.step_seconds * 1000) {
    const view = createView(entries, new Date(D).toISOString());
    const members = view.cohort(spec.universe).active;
    const regime = spec.regimes.classify(view, members, spec.regimes.params);
    for (const s of members) {
      const r = model.score(view, s, null);
      out.push({ subject: s, t: new Date(D).toISOString(), cell: `${classOf(s)}|${regime}`, abstained: !!r.abstained });
    }
  }
  return out;
}
const allEvents = [...new Set(entries.map((e) => e.subject_id))].flatMap((s) => baseSpec().outcome.label(entries, s));
{
  const spec = baseSpec();
  const rep = runWalkForward(entries, spec);
  let bad = 0; const detail = [];
  rep.folds.forEach((fold, fi) => {
    const dec = decisionsFor(spec, peggedModel, fi).filter((d) => d.cell.startsWith("stablecoin"));
    const o = attributeEventsOracle(dec, allEvents, { horizon_seconds: spec.horizon_seconds, data_end: spec.data_range.end });
    for (const c of fold.cells.filter((x) => x.class === "stablecoin")) {
      const ov = o.get(`${c.class}|${c.regime}`) ?? 0;
      if (ov !== c.counts.events) { bad++; detail.push({ fold: fold.id, cell: c.regime, prod: c.counts.events, oracle: ov }); }
    }
  });
  check("walk-forward events per stablecoin cell equal the oracle's attribution for the fixture model (positive control)", bad === 0, detail);
}

// ═════════════════════════ Part 2: divergences ════════════════════════════════

const observed = {};

// S28-F01: events that start before coverage are counted as missed, not censored.
{
  const args = { warnings: [{ subject: "a", t: isoh(30) }], events: [{ subject: "a", type: "peg_loss", start: isoh(5) }, { subject: "a", type: "peg_loss", start: isoh(40) }],
    horizon_seconds: 24 * 3600, data_range: { start: isoh(10), end: isoh(200) }, min_events: 0 };
  const p = warningMetrics(args), o = warningMetricsOracle(args);
  observed["S28-F01"] = { production: { events: p.counts.events, missed: p.counts.missed, censored_events: p.counts.censored_events }, oracle: { events: o.counts.events, missed: o.counts.missed, censored_events: o.counts.censored_events } };
}

// S28-F02: a peg-loss series with an unavailable (null) price labels a breach.
{
  const series = [{ t: isoh(0), price: 1 }, { t: isoh(1), price: null }, { t: isoh(30), price: null }, { t: isoh(31), price: 1 }];
  const args = { deviation: 0.05, min_duration_seconds: 24 * 3600 };
  observed["S28-F02"] = { production: labelPegLoss(series, args).length, oracle: pegLossOracle(series, args).length };
}

// S28-F03: a drawdown series with a null price labels a 100 % drawdown.
{
  const series = [{ t: isoh(0), price: 100 }, { t: isoh(24), price: null }, { t: isoh(48), price: 101 }];
  const args = { decline: 0.3, window_seconds: 7 * 86400 };
  const p = labelDrawdown(series, args);
  observed["S28-F03"] = { production: { events: p.length, max_decline: p[0]?.max_decline ?? null }, oracle: { events: drawdownOracle(series, args).length } };
}

// S28-F04: a NaN depth not marked unavailable hides a real liquidity shock inside the window.
{
  const series = [{ t: isoh(0), depth: 1e6, status: "observed" }, { t: isoh(1), depth: NaN, status: "observed" }, { t: isoh(2), depth: 1e5, status: "observed" }];
  const args = { drop: 0.5, window_seconds: 86400 };
  observed["S28-F04"] = { production: labelLiquidityShock(series, args).length, oracle: liquidityShockOracle(series, args).length };
}

// S28-F05: walk-forward drops events preceded only by abstentions; a model can lower its misses by abstaining.
{
  const hider = { ...peggedModel, id: "selective-abstainer", score(view, s) {
    if (BAD.includes(s)) return { severity: null, abstained: true, reason: "insufficient_history" };
    return peggedModel.score(view, s);
  } };
  const spec = baseSpec();
  const fold = (m) => runWalkForward(entries, baseSpec({ model: m })).folds[0].cells.filter((c) => c.class === "stablecoin");
  const sum = (cs, k) => cs.reduce((a, c) => a + c.counts[k], 0);
  const base = fold(peggedModel), hid = fold(hider);
  const dec = decisionsFor(spec, hider, 0).filter((d) => d.cell.startsWith("stablecoin"));
  const o = attributeEventsOracle(dec, allEvents, { horizon_seconds: spec.horizon_seconds, data_end: spec.data_range.end });
  observed["S28-F05"] = {
    production: { events_fixture_model: sum(base, "events"), events_selective_abstainer: sum(hid, "events"), abstentions_selective_abstainer: sum(hid, "abstentions") },
    oracle: { events_selective_abstainer: [...o.values()].reduce((a, b) => a + b, 0) },
  };
}

// S28-F06: a null severity without the abstained flag is neither a warning nor an abstention.
{
  const silent = { ...peggedModel, id: "null-severity", score(view, s) { return classOf(s) === "stablecoin" ? { severity: null, abstained: false } : { severity: null, abstained: true, reason: "not_applicable" }; } };
  const cs = runWalkForward(entries, baseSpec({ model: silent })).folds[0].cells.filter((c) => c.class === "stablecoin");
  observed["S28-F06"] = { production: { decisions: cs.reduce((a, c) => a + c.counts.decisions, 0), abstentions: cs.reduce((a, c) => a + c.counts.abstentions, 0), warnings: cs.reduce((a, c) => a + c.counts.warnings, 0) } };
}

// S28-F07: the comparison panel scores decisions whose horizon passes the data end as non-events.
{
  const spec = baseSpec({ folds: [{ id: "late", train: { start: day(0), end: day(59) }, test: { start: day(75), end: day(115) } }] });
  const rows = scorePanel(entries, spec, peggedModel);
  const end = Date.parse(spec.data_range.end), Hms = spec.horizon_seconds * 1000;
  const unresolved = rows.filter((r) => Date.parse(r.t) + Hms > end);
  observed["S28-F07"] = { production: { rows: rows.length, unresolved_rows: unresolved.length, unresolved_scored_as_non_event: unresolved.filter((r) => !r.abstained && r.event === false).length, unresolved_censored: unresolved.filter((r) => r.event === null).length },
    oracle: { unresolved_scored_as_non_event: 0 } };
}

// S28-F08: the minimum event count is checked before pairing; a cell can be "complete" with fewer paired events.
{
  const spec = baseSpec({ folds: [baseSpec().folds[0]] });
  const thin = { id: "thin-baseline", version: "x", kind: "thin", score(view, s) {
    if (BAD.slice(1).includes(s)) return { severity: null, abstained: true, reason: "input_missing" };
    return { severity: classOf(s) === "stablecoin" ? 1 : 0, abstained: false };
  } };
  const cmp = compareToBaselines(entries, spec, peggedModel, [thin], { resamples: 50, seed: 7, min_events: 2, min_subjects: 6 });
  const m = scorePanel(entries, spec, peggedModel), b = scorePanel(entries, spec, thin);
  const bKey = new Map(b.filter((r) => !r.abstained).map((r) => [`${r.subject}|${r.t}|${r.class}|${r.regime}`, r]));
  // In the fixture each delisted subject has exactly one peg-loss event, so
  // distinct event-bearing subjects = distinct events.
  const perCell = {};
  for (const c of cmp.cells.filter((x) => x.class === "stablecoin")) {
    const inCell = m.filter((r) => r.class === c.class && r.regime === c.regime);
    const paired = inCell.filter((r) => !r.abstained && bKey.has(`${r.subject}|${r.t}|${r.class}|${r.regime}`));
    perCell[`${c.class}|${c.regime}`] = {
      status: c.status, counted_as_events: c.counts.events, paired_reported_events: c.counts.paired?.[thin.id]?.events ?? null,
      distinct_events: new Set(inCell.filter((r) => r.event).map((r) => r.subject)).size,
      paired_distinct_events: new Set(paired.filter((r) => r.event).map((r) => r.subject)).size,
    };
  }
  const v = Object.values(perCell);
  const at10 = compareToBaselines(entries, spec, peggedModel, [thin], { resamples: 20, seed: 7, min_events: 10, min_subjects: 6 });
  observed["S28-F08"] = { production: { min_events: 2,
    with_min_events_10_complete_cells: at10.cells.filter((c) => c.status === "complete").map((c) => `${c.class}|${c.regime}`),
    complete_cells_with_fewer_distinct_events_than_min: v.filter((x) => x.status === "complete" && x.distinct_events < 2).length,
    complete_cells_with_fewer_paired_distinct_events_than_min: v.filter((x) => x.status === "complete" && x.paired_distinct_events < 2).length, cells: perCell } };
}

// S28-F09: overlapping test windows across folds are accepted.
{
  let err = null;
  try {
    runWalkForward(entries, baseSpec({ folds: [
      { id: "f1", train: { start: day(0), end: day(29) }, test: { start: day(45), end: day(90) } },
      { id: "f2", train: { start: day(0), end: day(59) }, test: { start: day(75), end: day(104) } },
    ] }));
  } catch (e) { err = e.code || e.message; }
  observed["S28-F09"] = { production: { refused: err !== null, overlap_days: 16 } };
}

// S28-F10: archive admission accepts status "observed" with a null value, and refuses NaN.
{
  const raw = { kind: "observation", subject_id: "ast_0123456789abcdefghjkmnpqrs", source: "s", dataset: "price_usd", observed_at: "2026-01-01T00:00:00Z",
    ingested_at: "2026-01-01T01:00:00Z", effective_date: "2026-01-01", status: "observed", unit: "USD" };
  const tryAdmit = (extra) => { try { const e = admit({ ...raw, ...extra }, { licences: { s: "full" } }); return `admitted:${e.status}:${e.value}`; } catch (err) { return `refused:${err.code || "error"}`; } };
  observed["S28-F10"] = { production: { observed_null: tryAdmit({ value: null }), observed_missing: tryAdmit({}), observed_nan: tryAdmit({ value: NaN }), observed_zero_null: tryAdmit({ value: null, status: "observed_zero" }), observed_zero_value: tryAdmit({ value: 0, status: "observed_zero" }), unavailable_null: tryAdmit({ value: null, status: "unavailable", reason: "outage" }) },
    oracle: { observed_null: "refused" } };
}

// S28-A01 (ambiguity): a late warning with no event after it is not a false alarm.
{
  const args = { warnings: [{ subject: "a", t: isoh(50) }], events: [{ subject: "a", type: "peg_loss", start: isoh(40) }], horizon_seconds: 24 * 3600, data_range: { start: isoh(0), end: isoh(500) }, min_events: 0 };
  const p = warningMetrics(args);
  observed["S28-A01"] = { production: { false_alarms: p.counts.false_alarms, missed: p.counts.missed },
    oracle_literal_reading: { false_alarms: warningMetricsOracle(args, { late_is_false_alarm: true }).counts.false_alarms } };
}

// S28-A02 (ambiguity): with the default gap limit a 30-day hole does not end a peg breach.
{
  const series = [{ t: isoh(0), price: 0.9 }, { t: isoh(720), price: 0.9 }, { t: isoh(721), price: 1 }];
  const args = { deviation: 0.05, min_duration_seconds: 7 * 86400 };
  observed["S28-A02"] = { production: labelPegLoss(series, args).length, oracle_with_1d_gap_limit: pegLossOracle(series, { ...args, max_gap_seconds: 86400 }).length };
}

// Resolved findings are now regression checks against the expected behaviour,
// in addition to preserving the original measured divergence and its new observation.
const fixed = {
  "S28-F01": () => JSON.stringify(observed["S28-F01"].production) === JSON.stringify(observed["S28-F01"].oracle),
  "S28-F02": () => observed["S28-F02"].production === observed["S28-F02"].oracle,
  "S28-F03": () => observed["S28-F03"].production.events === observed["S28-F03"].oracle.events,
  "S28-F04": () => observed["S28-F04"].production === observed["S28-F04"].oracle,
  "S28-F05": () => observed["S28-F05"].production.events_selective_abstainer === observed["S28-F05"].oracle.events_selective_abstainer,
  "S28-F06": () => { const p = observed["S28-F06"].production; return p.decisions === p.abstentions && p.warnings === 0; },
  "S28-F07": () => { const p = observed["S28-F07"].production; return p.unresolved_rows > 0 && p.unresolved_censored === p.unresolved_rows && p.unresolved_scored_as_non_event === 0; },
  "S28-F08": () => { const p = observed["S28-F08"].production; const cells = Object.values(p.cells);
    return cells.length === 2 && cells.every((c) => c.status === "insufficient" && c.counted_as_events === c.distinct_events && c.paired_reported_events === c.paired_distinct_events && c.paired_distinct_events === 1) &&
      p.with_min_events_10_complete_cells.length === 0; },
  "S28-F09": () => observed["S28-F09"].production.refused,
  "S28-F10": () => { const p = observed["S28-F10"].production; return p.observed_null === "refused:missing_value" && p.observed_missing === "refused:missing_value" &&
    p.observed_nan.startsWith("refused:") && p.observed_zero_null === "refused:missing_value" && p.observed_zero_value === "admitted:observed_zero:0" && p.unavailable_null === "admitted:unavailable:null"; },
};
for (const [id, assertion] of Object.entries(fixed)) check(`${id} regression satisfies the corrected contract`, assertion(), observed[id]);

// ── compare with the committed record ─────────────────────────────────────
let revision = "unknown";
try { revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch {}
if (WRITE) {
  const prev = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : { records: [] };
  const meta = Object.fromEntries(prev.records.map((r) => [r.id, r]));
  const records = Object.entries(observed).map(([id, obs]) => ({ ...(meta[id] || { id }), observed: obs }));
  fs.mkdirSync(path.dirname(RECORD), { recursive: true });
  fs.writeFileSync(RECORD, JSON.stringify({ ...prev, measured_at_revision: revision, records }, null, 2) + "\n");
  console.log(`wrote ${path.relative(root, RECORD)} at ${revision}`);
}
const committed = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : { records: [] };
const byId = Object.fromEntries(committed.records.map((r) => [r.id, r]));
for (const [id, obs] of Object.entries(observed)) {
  const rec = byId[id];
  check(`${id} ${rec?.title ?? "(no record)"}: observed behaviour matches the committed record`, rec && JSON.stringify(rec.observed) === JSON.stringify(obs), { recorded: rec?.observed, observed: obs });
}
check("every committed record has a probe in this suite", committed.records.every((r) => r.id in observed), committed.records.map((r) => r.id).filter((id) => !(id in observed)));
check("every record states the spec reference, expected and status", committed.records.every((r) => r.spec && r.expected && ["divergence", "ambiguity", "resolved"].includes(r.status) && (r.status !== "resolved" || (r.prior_observed && fixed[r.id]?.()))));

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
