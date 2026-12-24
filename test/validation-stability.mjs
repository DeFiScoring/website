// #250 stability and robustness invariants: display currency, market shocks
// (direction, bound, hysteresis, stored sensitivity), outage at the model-input
// level, and stale-data quarantine. Each checker is run on a fixture toy model
// and on a broken variant that it must catch; stale and outage checks also run
// on the #251 baselines. Pure and offline; SYNTHETIC DATA ONLY.
import { admit, buildArchive } from "../validation/lib/pit-archive.js";
import { BASELINES } from "../validation/lib/baselines.js";
import {
  checkCurrencyInvariance, sensitivityTable, checkShockResponse, compareSensitivity,
  countBandChanges, checkOutageFamily, checkStaleQuarantine, OUTAGE_MODES, IMPOSSIBLE_OBSERVATIONS,
  checkShockMembership, rankCohort,
} from "../validation/lib/invariants.js";
import {
  model, broken, PARAMS, NOW, BASE_INPUTS, SHOCKS, MAGNITUDES, DISPLAYS, COHORT,
} from "../validation/fixtures/stability/toy-model.mjs";
import { generateScenario, SOURCES, UNIVERSE, DECISION_TIME } from "../validation/fixtures/baselines/generate.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}

// --- membership under shock (#250, #748) ------------------------------------------
{
  // A severe shock during which depth and volatility go unreported takes
  // coverage below the floor, so members abstain from magnitude 0.5 on.
  const gone = { status: "unavailable", value: null, reason: "provider_outage", source: "src_fixture" };
  const drain = { name: "depth_unreported", apply: (i, m) => (m >= 0.5 ? { ...i, depth: gone, volatility: gone } : i) };
  const all = [...SHOCKS, drain];
  const good = checkShockMembership(model, COHORT, all, MAGNITUDES, { now: NOW });
  const abstainedSomewhere = good.points.some((p) => p.abstained > 0);
  check("shock membership: every frozen member is ranked or listed as abstained with reasons at every shock and magnitude",
    good.ok && good.members === 4 && abstainedSomewhere && good.points.every((p) => p.ranked + p.abstained === 4), good.failures.slice(0, 2));
  // rankCohort filters abstentions out without listing them: a shock silently shrinks the cohort.
  const silent = checkShockMembership(model, COHORT, all, MAGNITUDES, { now: NOW }, { rank: (m, c, ctx) => ({ ranked: rankCohort(m, c, ctx) }) });
  check("shock membership: a ranking that drops abstaining members without listing them is caught, members named",
    !silent.ok && silent.failures.every((f) => f.shock === "depth_unreported" && f.missing.length > 0), silent.failures.slice(0, 2));
}

// --- 1. display currency --------------------------------------------------------
{
  const good = checkCurrencyInvariance(model, BASE_INPUTS, DISPLAYS, { now: NOW, cohort: COHORT });
  check("currency: severity, band, rank and snapshot hash identical across USD/EUR/JPY", good.ok, good.failures);
  const outs = DISPLAYS.map((d) => model(BASE_INPUTS, { now: NOW, ...d }));
  check("currency: only presentation fields differ", new Set(outs.map((o) => o.presentation.depth_display)).size === 3);
  const bad = checkCurrencyInvariance(broken.currency_leak, BASE_INPUTS, DISPLAYS, { now: NOW, cohort: COHORT });
  check("currency: a model that converts an input by display FX is caught (fields named)",
    !bad.ok && bad.failures.some((f) => f.fields.includes("severity")), bad.failures);
}

// --- 2. market shocks -----------------------------------------------------------
const table = sensitivityTable(model, BASE_INPUTS, SHOCKS, MAGNITUDES, { now: NOW });
{
  const r = checkShockResponse(table, { max_step: 100 });
  check("shocks: severity is monotone non-improving and bounded for all four scripted worsenings", r.ok, r.failures);
  check("shocks: sensitivity table covers 4 shocks x 11 magnitudes and carries its hash",
    table.rows.length === 4 && table.rows.every((x) => x.points.length === 11) && /^sha256:/.test(table.table_hash));
  const nm = checkShockResponse(sensitivityTable(broken.non_monotone, BASE_INPUTS, SHOCKS, MAGNITUDES, { now: NOW }), { max_step: 100 });
  check("shocks: a model whose risk improves as liquidity is withdrawn is caught",
    !nm.ok && nm.failures.some((f) => f.kind === "improved_under_worsening" && f.shock === "liquidity_withdrawal"), nm.failures);
  const ub = checkShockResponse(sensitivityTable(broken.unbounded, BASE_INPUTS, SHOCKS, MAGNITUDES, { now: NOW }), { max_step: 100 });
  check("shocks: a step-jump response to a bounded input change is caught as unbounded",
    !ub.ok && ub.failures.some((f) => f.kind === "unbounded_response" && f.shock === "price_gap"), ub.failures);
  const same = compareSensitivity(table, sensitivityTable(model, BASE_INPUTS, SHOCKS, MAGNITUDES, { now: NOW }), { tolerance: 0.5 });
  check("shocks: an unchanged model reproduces its stored sensitivity table", same.ok);
  const drift = compareSensitivity(table, sensitivityTable(broken.unbounded, BASE_INPUTS, SHOCKS, MAGNITUDES, { now: NOW }), { tolerance: 0.5 });
  check("shocks: sensitivity drift beyond tolerance is flagged for review", drift.needs_review && drift.drift.length > 0);
}
{
  // Boundary fixture: find the drawdown that puts severity on the 25 edge,
  // then oscillate it so severity moves inside +/- 1 (< hysteresis width 2).
  const sev = (dd) => model({ ...BASE_INPUTS, drawdown: { ...BASE_INPUTS.drawdown, value: dd } }, { now: NOW }).severity;
  const EDGE = PARAMS.band_edges[0];
  let lo = 0, hi = 0.8;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (sev(mid) < EDGE) lo = mid; else hi = mid; }
  const edge = hi;
  const slope = (sev(edge + 0.01) - sev(edge)) / 0.01;
  const delta = 0.9 / slope;
  const seq = Array.from({ length: 20 }, (_, i) => ({ ...BASE_INPUTS, drawdown: { ...BASE_INPUTS.drawdown, value: edge + (i % 2 ? delta : -delta) } }));
  const sevs = seq.map((x) => model(x, { now: NOW }).severity);
  check("boundary fixture oscillates across the band edge within the hysteresis width",
    sevs.some((s) => s < EDGE) && sevs.some((s) => s >= EDGE) && sevs.every((s) => Math.abs(s - EDGE) < PARAMS.hysteresis), sevs.slice(0, 4));
  const g = countBandChanges(model, seq, { now: NOW });
  check("hysteresis: no more than one band change for an input oscillating inside the width", g.changes <= 1, g);
  const b = countBandChanges(broken.no_hysteresis, seq, { now: NOW });
  check("hysteresis: a model without hysteresis is caught (many band changes)", b.changes > 1, b.changes);
}

// --- 3. outage (model-input level) ------------------------------------------------
{
  const r = checkOutageFamily(model, BASE_INPUTS, { now: NOW });
  check("outage: 4 inputs x 6 modes, no rating from fabricated or zero-substituted inputs, every output has a reason code",
    r.ok && r.cells.length === 24, r.failures);
  check("outage: the six modes are timeout, error, empty, malformed, partial, conflicting",
    Object.keys(OUTAGE_MODES).join() === "timeout,error,empty,malformed,partial,conflicting");
  const z = checkOutageFamily(broken.zero_substitute, BASE_INPUTS, { now: NOW });
  check("outage: a model that substitutes zeros is caught (rated_despite_outage / zero_substituted)",
    !z.ok && z.failures.some((f) => f.kind === "zero_substituted") && z.failures.some((f) => f.kind === "rated_despite_outage"), z.failures.slice(0, 3));
  const im = checkOutageFamily(model, BASE_INPUTS, { now: NOW }, { table: IMPOSSIBLE_OBSERVATIONS });
  check("outage: an observed value that is null, absent, NaN or infinite is a gap with a reason (4 inputs x 4), never zero or NaN",
    im.ok && im.cells.length === 16, im.failures);
  const nan = checkOutageFamily(broken.nan_passthrough, BASE_INPUTS, { now: NOW }, { table: IMPOSSIBLE_OBSERVATIONS });
  check("outage: a model that lets NaN through is caught on every input (non_finite_severity)",
    !nan.ok && Object.keys(BASE_INPUTS).every((k) => nan.failures.some((f) => f.input === k && f.mode === "observed_nan" && f.kind === "non_finite_severity")), nan.failures.slice(0, 3));
  const zi = checkOutageFamily(broken.zero_substitute, BASE_INPUTS, { now: NOW }, { table: IMPOSSIBLE_OBSERVATIONS });
  check("outage: a model that reads an observed gap as zero is caught", zi.failures.some((f) => f.mode === "observed_null" && f.kind === "zero_substituted"), zi.failures.slice(0, 3));
  const two = model({ ...BASE_INPUTS, drawdown: OUTAGE_MODES.timeout(BASE_INPUTS.drawdown), depth: OUTAGE_MODES.error(BASE_INPUTS.depth) }, { now: NOW });
  check("outage: losing inputs below the coverage floor abstains with both reasons",
    two.status === "abstained" && two.severity === null && two.reasons.some((r) => r.startsWith("drawdown")) && two.reasons.some((r) => r.startsWith("depth")), two);
}
{
  // On a real subject: a gap record on the decision day makes each baseline
  // abstain for that subject (reason unavailable), never rank it.
  const f = generateScenario("size");
  const victim = f.subjects[20];
  const day = DECISION_TIME.slice(0, 10);
  const gapped = f.deliveries.map((d) => (d.kind === "observation" && d.subject_id === victim && d.effective_date === day
    ? { ...d, value: null, status: "unavailable", reason: "provider_outage", ingested_at: d.ingested_at.replace("00:05", "00:04") }
    : d));
  // keep only the gap version for that day: drop the original deliveries for the victim on that day
  const deliveries = gapped.filter((d) => !(d.kind === "observation" && d.subject_id === victim && d.effective_date === day && d.status !== "unavailable"));
  const a = buildArchive(deliveries.map((d) => admit(d, { licences: SOURCES })));
  const liq = BASELINES.liquidity(a, { universe: UNIVERSE, decision_time: DECISION_TIME });
  const cap = BASELINES.market_cap(a, { universe: UNIVERSE, decision_time: DECISION_TIME });
  check("outage on baselines: a decision-day gap abstains (liquidity: unavailable; cap: provider_outage), never ranked",
    liq.abstained.some((x) => x.subject_id === victim && x.reason === "unavailable")
    && cap.abstained.some((x) => x.subject_id === victim && /provider_outage/.test(x.reason))
    && !liq.ranked.some((x) => x.subject_id === victim) && !cap.ranked.some((x) => x.subject_id === victim),
    { liq: liq.abstained.filter((x) => x.subject_id === victim), cap: cap.abstained.filter((x) => x.subject_id === victim) });
}

// --- 4. stale-data quarantine -------------------------------------------------------
{
  // Clock ages every input from 1h old; budgets are 6h (peg), 1d (depth),
  // 2d (drawdown), 3d (volatility). Steps hit each budget exactly and 1 ms past.
  const base = Date.parse(NOW);
  const asOf = (k) => Date.parse(BASE_INPUTS[k].as_of);
  const clock = [base];
  for (const k of Object.keys(PARAMS.budgets_ms)) { clock.push(asOf(k) + PARAMS.budgets_ms[k], asOf(k) + PARAMS.budgets_ms[k] + 1); }
  const times = [...new Set(clock)].sort((a, b) => a - b).map((t) => new Date(t).toISOString());
  const r = checkStaleQuarantine(model, BASE_INPUTS, PARAMS.budgets_ms, times, { coverage_floor: PARAMS.coverage_floor });
  check("quarantine: inputs excluded exactly past budget (age == budget still used), listed, coverage never rises, abstains below floor", r.ok, r.failures);
  const atPeg = r.steps.find((s) => s.now === new Date(asOf("peg") + PARAMS.budgets_ms.peg).toISOString());
  const pastPeg = r.steps.find((s) => s.now === new Date(asOf("peg") + PARAMS.budgets_ms.peg + 1).toISOString());
  check("quarantine: peg is used at exactly its 6h budget and quarantined 1 ms later",
    !atPeg.quarantined.includes("peg") && pastPeg.quarantined.includes("peg") && pastPeg.coverage < atPeg.coverage, { atPeg, pastPeg });
  check("quarantine: the model abstains once coverage falls below the floor", r.steps.some((s) => s.status === "abstained") && r.steps[r.steps.length - 1].status === "abstained");
  const nq = checkStaleQuarantine(broken.no_quarantine, BASE_INPUTS, PARAMS.budgets_ms, times, { coverage_floor: PARAMS.coverage_floor });
  check("quarantine: a model that keeps using aged inputs is caught", !nq.ok && nq.failures.some((f) => f.kind === "quarantine_mismatch"));
  // A value with no known age: undated, unreadable date, or dated after the clock.
  const day = [new Date(base).toISOString()];
  const opt = { coverage_floor: PARAMS.coverage_floor };
  for (const [label, as_of] of [["no date", null], ["an unreadable date", "yesterday"], ["a date 1 ms in the future", new Date(base + 1).toISOString()]]) {
    const inputs = { ...BASE_INPUTS, depth: { ...BASE_INPUTS.depth, as_of } };
    const u = checkStaleQuarantine(model, inputs, PARAMS.budgets_ms, day, opt);
    check(`quarantine: a value with ${label} is quarantined, not treated as fresh`, u.ok && u.steps[0].quarantined.join() === "depth", u);
    const uf = checkStaleQuarantine(broken.undated_is_fresh, inputs, PARAMS.budgets_ms, day, opt);
    check(`quarantine: a model that uses a value with ${label} is caught`, uf.failures.some((f) => f.kind === "quarantine_mismatch"), uf.failures);
  }
  const now0 = checkStaleQuarantine(model, { ...BASE_INPUTS, depth: { ...BASE_INPUTS.depth, as_of: day[0] } }, PARAMS.budgets_ms, day, opt);
  check("quarantine: a value dated exactly at the clock is fresh", now0.ok && now0.steps[0].quarantined.length === 0, now0);
}
{
  // On a real subject: the liquidity baseline's 2-day depth budget, exactly.
  const f = generateScenario("size");
  const a = buildArchive(f.deliveries.map((d) => admit(d, { licences: SOURCES })));
  // Stale-depth subjects' last depth observation: day 40 00:00 (5 days before decision day 45).
  const last = "2026-02-09T00:00:00.000Z";
  const at = (ms) => new Date(Date.parse(last) + ms).toISOString();
  const budget = 2 * 86400000;
  const subj = f.defects.staleDepth[0];
  // knowledge time must cover the day-40 ingestion; decision dates are within the archive
  const exact = BASELINES.liquidity(a, { universe: UNIVERSE, decision_time: at(budget) });
  const past = BASELINES.liquidity(a, { universe: UNIVERSE, decision_time: at(budget + 1) });
  check("quarantine on baselines: depth exactly 2 days old is ranked; 1 ms older abstains as stale",
    exact.ranked.some((x) => x.subject_id === subj) && past.abstained.some((x) => x.subject_id === subj && x.reason === "stale"),
    { exact: exact.abstained.filter((x) => x.subject_id === subj), past: past.abstained.filter((x) => x.subject_id === subj) });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
