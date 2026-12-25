/* Gated cohort expansion 25 -> 100 on a synthetic 150-candidate universe (#170).
 * Standalone: `node test/cohort-expansion.mjs`. No feed, no network.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { selectCohort } from "../worker/lib/cohort-selection.js";
import { buildSnapshot, persistSnapshot as persistChecked } from "../worker/lib/rank-snapshot.js";
// These fixtures publish snapshots built from declared inputs that are not all
// stored as observations, so the publication precondition (#589: ranked rows
// reconcile with the stored observations they cite) is switched off here,
// explicitly. test/rank-snapshot.mjs section "publication reconciles" covers it.
const persistSnapshot = (db, b, o = {}) => persistChecked(db, b, { reconcile: false, ...o });
import { computeCoverage, persistCoverage, coverageSeries } from "../worker/lib/coverage.js";
import { evaluateGates, withheldRate, cohortMarkers, coverageMovement, UNSET_GATES, GATES, RECORDED_STEPS, RECORDED_MIN_PERIODS, PERIOD, nextStep, evaluateStep } from "../worker/lib/cohort-expansion.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { mintId } from "../worker/lib/ids.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "migrations");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const iso = (t) => new Date(t).toISOString();
const H = 3600000, DAY = 24 * H;
const T1 = Date.parse("2026-11-02T00:00:00Z"), T2 = T1 + 7 * DAY;
const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const E18 = "000000000000000000";

// 150 candidates; price 1000 - i; three flagged ones (withheld at every size).
// Deterministic bytes only in this synthetic fixture; production ids stay opaque.
const ids = Array.from({ length: 152 }, (_, i) => mintId("asset", { random: () => Uint8Array.from({ length: 16 }, (_, j) => j === 15 ? i : 0) }));
const FLAGGED = { 40: { licenceRestricted: true }, 60: { conflictingSources: true }, 80: { underCorrection: true } };
function candidate(i, t, { price } = {}) {
  return {
    subject: { subject_type: "asset", subject_id: ids[i] },
    inclusion: { decision: "included", reasons: [] },
    price: { amount: price ?? String(1000 - i), currency: "USD", observed_at: iso(t - H) },
    supply: { base: "1000" + E18, decimals: 18, observed_at: iso(t - H) },
    flags: FLAGGED[i] || {},
    inputs: { price_obs_id: `pob_${i}_${price ? t : T1}`, supply_obs_id: `sob_${i}` },
  };
}
// Step 1 (25): candidates 0..149. Step 2 (100): two newly listed large assets
// (150, 151) at the top, and candidate 10 re-priced (a market move).
const step1 = Array.from({ length: 150 }, (_, i) => candidate(i, T1));
const step2 = [...Array.from({ length: 150 }, (_, i) => candidate(i, T2, i === 10 ? { price: "995" } : {})),
  candidate(150, T2, { price: "5000" }), candidate(151, T2, { price: "4000" })];
// Keep unchanged inputs' observation ids identical across steps.
for (const c of step2) if (!c.inputs.price_obs_id.endsWith(String(T2))) c.inputs.price_obs_id = `pob_${ids.indexOf(c.subject.subject_id)}_${T1}`;

const db = new D1(MIG);
// Seed fixture price lineage for every step-1 candidate, including those
// outside the size cut. Supply is intentionally absent. This exercises the
// read across the D1 binding limit without pretending these are live inputs.
for (const c of step1) {
  await db.prepare(`INSERT INTO price_observations
    (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, quote_currency, price, source_kind)
    VALUES (?, 'asset', ?, ?, ?, 0, 'fixture-price', 'fixture:cohort-expansion', 'observed', 'USD', ?, 'aggregator')`)
    .bind(c.inputs.price_obs_id, c.subject.subject_id, T1 - H, T1, c.price.amount).run();
}
let statements = 0;
const counting = { prepare: (...a) => { statements++; return db.prepare(...a); }, batch: (s) => db.batch(s) };
const snap = async (t, sel) => buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(t), max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: sel.members });
const get = async (url, opts = {}) => {
  const res = await handleV1Rankings(new Request("https://x.test" + url), { HEALTH_DB: db }, { now: () => T2 + DAY, ...opts });
  return { status: res.status, text: await res.text() };
};

const sel1 = selectCohort(step1, { size: 25 });
const b1 = await snap(T1, sel1);
const p1 = await persistSnapshot(db, b1, { now: iso(T1 + H) });
const h1 = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(p1.snapshot_id).first();
const cov1 = computeCoverage({ header: h1, rows: b1.rows });
await persistCoverage(db, h1, cov1, { now: iso(T1 + H) });
check("step 1: 25 ranked, 3 withheld", h1.n_ranked === 25 && h1.n_withheld === 3, h1);
const before = await get(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(p1.snapshot_id)}&include=all&limit=500`);
const beforeRows = JSON.parse(before.text).data;
check("step 1: include=all succeeds with all 150 rows and their price lineage across the D1 binding limit", before.status === 200 && Array.isArray(beforeRows) && beforeRows.length === 150 && beforeRows.every((r) => r.inputs.price_source_id === "fixture-price" && r.inputs.price_observed_at === iso(T1 - H) && r.inputs.supply_source_id === null), { status: before.status, rows: beforeRows?.length });

/* ---- gates ---- */
{
  const unset = evaluateGates({ from: 25, to: 100, measured: [], gates: UNSET_GATES });
  check("unset gates refuse the step and name every unset gate", unset.status === "refused" && Object.keys(GATES).every((g) => unset.failing.some((f) => f.gate === g && f.reason === "gate-not-set")) && unset.failing.some((f) => f.gate === "period"), unset.failing);
  const gates = { freshness_p95_s: 7200, withheld_rate: "0.100000", unexplained_rank_changes: 0, d1_rows_read: 5000, d1_rows_written: 500, subrequests: 50 };
  const good = (end, o = {}) => ({ period_end: end, freshness_p95_s: 3600, withheld_rate: withheldRate(h1), unexplained_rank_changes: 0, d1_rows_read: 1000, d1_rows_written: 200, subrequests: 10, ...o });
  check("withheld rate from the header is exact (3/28)", withheldRate(h1) === "0.107142", withheldRate(h1));
  const refused = evaluateGates({ from: 25, to: 100, measured: [good("w1"), good("w2")], gates, minPeriods: 2 });
  check("withheld-row rate above threshold: step refused, failing gate named", refused.status === "refused" && refused.failing.length === 2 && refused.failing.every((f) => f.gate === "withheld_rate" && f.reason === "above-threshold"), refused.failing);
  const ok = evaluateGates({ from: 25, to: 100, measured: [good("w1", { withheld_rate: "0.050000" }), good("w2", { withheld_rate: "0.040000" })], gates, minPeriods: 2 });
  check("all gates met for the stated period: gates-met", ok.status === "gates-met" && ok.failing.length === 0, ok);
  const short = evaluateGates({ from: 25, to: 100, measured: [good("w1", { withheld_rate: "0.05" })], gates, minPeriods: 2 });
  check("too few measured periods: refused", short.status === "refused" && short.failing[0].reason === "not-enough-measured-periods");
  const missing = evaluateGates({ from: 25, to: 100, measured: [good("w1", { subrequests: undefined, withheld_rate: "0.05" }), good("w2", { withheld_rate: "0.05" })], gates, minPeriods: 2 });
  check("an unmeasured metric refuses, never passes", missing.status === "refused" && missing.failing[0].gate === "subrequests" && missing.failing[0].reason === "not-measured");
  let threw = false; try { evaluateGates({ from: 100, to: 25, measured: [], gates }); } catch { threw = true; }
  check("a step must grow the cohort", threw);
}

/* ---- recorded steps and period (owner, 15 Dec 2026) ---- */
{
  check("recorded steps are 25 -> 50 -> 100, period 7 daily snapshots", JSON.stringify(RECORDED_STEPS) === "[25,50,100]" && RECORDED_MIN_PERIODS === 7 && PERIOD === "daily-snapshot");
  check("nextStep: 25 -> 50, 50 -> 100, 100 -> none, 30 -> none", nextStep(25) === 50 && nextStep(50) === 100 && nextStep(100) === null && nextStep(30) === null);
  const gates = { freshness_p95_s: 7200, withheld_rate: "0.100000", unexplained_rank_changes: 0, d1_rows_read: 5000, d1_rows_written: 500, subrequests: 50 };
  const day = (n, o = {}) => ({ period_end: new Date(Date.UTC(2027, 0, n, 1)).toISOString(), freshness_p95_s: 3600, withheld_rate: "0.050000", unexplained_rank_changes: 0, d1_rows_read: 1000, d1_rows_written: 200, subrequests: 10, ...o });
  const week = [1, 2, 3, 4, 5, 6, 7].map((n) => day(n));
  const ok = evaluateStep({ from: 25, measured: week, gates });
  check("evaluateStep: 7 consecutive daily snapshots meeting every gate allow 25 -> 50", ok.status === "gates-met" && ok.to === 50 && ok.min_periods === 7, ok);
  check("evaluateStep: from 50 the next step is 100", evaluateStep({ from: 50, measured: week, gates }).to === 100);
  const six = evaluateStep({ from: 25, measured: week.slice(1), gates });
  check("evaluateStep: 6 days are not enough", six.status === "refused" && six.failing.some((f) => f.reason === "not-enough-measured-periods" && f.need === 7));
  const gap = evaluateStep({ from: 25, measured: [1, 2, 3, 5, 6, 7, 8].map((n) => day(n)), gates });
  check("evaluateStep: a missing day refuses as periods-not-consecutive", gap.status === "refused" && gap.failing.some((f) => f.reason === "periods-not-consecutive"), gap.failing);
  const old = evaluateStep({ from: 25, measured: [day(1, { withheld_rate: "0.500000" }), ...[2, 3, 4, 5, 6, 7, 8].map((n) => day(n))], gates });
  check("evaluateStep: only the latest 7 days are consulted (an older failing day does not block)", old.status === "gates-met", old.failing);
  const bad = evaluateStep({ from: 25, measured: [...week.slice(0, 6), day(7, { withheld_rate: "0.200000" })], gates });
  check("evaluateStep: one failing day in the window refuses with the gate named", bad.status === "refused" && bad.failing.some((f) => f.gate === "withheld_rate" && f.reason === "above-threshold"));
  const duplicate = evaluateStep({ from: 25, measured: [day(1, { withheld_rate: "0.200000" }), ...week], gates });
  check("evaluateStep: duplicate on the first day of the latest seven cannot hide failed evidence", duplicate.status === "refused" && duplicate.failing.some((f) => f.reason === "periods-not-consecutive"), duplicate);
  const oldDuplicates = evaluateStep({ from: 25, measured: [day(1), day(1), ...[2, 3, 4, 5, 6, 7, 8].map((n) => day(n))], gates });
  check("evaluateStep: duplicate days outside the latest seven do not block", oldDuplicates.status === "gates-met", oldDuplicates);
  const negative = evaluateStep({ from: 25, measured: [...week.slice(0, 6), day(7, { d1_rows_read: -1 })], gates });
  check("evaluateStep: negative measured count is refused as not-measured", negative.status === "refused" && negative.failing.some((f) => f.gate === "d1_rows_read" && f.reason === "not-measured"), negative);
  const unsafe = evaluateStep({ from: 50, measured: [...week.slice(0, 6), day(7, { d1_rows_read: Number.MAX_SAFE_INTEGER + 1 })], gates: { ...gates, d1_rows_read: "9007199254740993" } });
  check("evaluateStep: unsafe integer metric is refused even below a threshold", unsafe.status === "refused" && unsafe.failing.some((f) => f.gate === "d1_rows_read" && f.reason === "not-measured"), unsafe);
  const ratio = evaluateStep({ from: 50, measured: [...week.slice(0, 6), day(7, { withheld_rate: "1.01" })], gates: { ...gates, withheld_rate: "1" } });
  check("evaluateStep: impossible withheld ratio is refused as not-measured", ratio.status === "refused" && ratio.failing.some((f) => f.gate === "withheld_rate" && f.reason === "not-measured"), ratio);
  const exact = evaluateStep({ from: 50, measured: [...week.slice(0, 6), day(7, { d1_rows_read: "9007199254740993" })], gates: { ...gates, d1_rows_read: "9007199254740992" } });
  check("evaluateStep: large decimal strings compare exactly, without numeric rounding", exact.status === "refused" && exact.failing.some((f) => f.gate === "d1_rows_read" && f.reason === "above-threshold"), exact);
  for (const [label, invalid] of [["negative threshold", { d1_rows_read: -1 }], ["unsafe numeric threshold", { d1_rows_read: Number.MAX_SAFE_INTEGER + 1 }], ["impossible ratio threshold", { withheld_rate: "1.01" }]]) {
    let refused = false;
    try { evaluateStep({ from: 25, measured: week, gates: { ...gates, ...invalid } }); } catch (e) { refused = e instanceof TypeError; }
    check(`evaluateStep: ${label} raises an error, never allows expansion`, refused);
  }
  check("evaluateStep: unset thresholds still refuse with gate-not-set", evaluateStep({ from: 25, measured: week }).failing.some((f) => f.reason === "gate-not-set"));
  check("evaluateStep: 100 has no further recorded step", evaluateStep({ from: 100, measured: week, gates }).failing[0].reason === "no-further-step");
  check("evaluateStep: an unrecorded size (25 -> 100 jump, or 30) is refused", evaluateStep({ from: 30, measured: week, gates }).failing[0].reason === "step-not-recorded");
}

/* ---- step 2: 100 ---- */
const sel2 = selectCohort(step2, { size: 100 });
statements = 0;
const b2 = await snap(T2, sel2);
const p2 = await persistSnapshot(counting, b2, { now: iso(T2 + H) });
const writeStatements = statements;
const h2 = await db.prepare("SELECT * FROM rank_snapshots WHERE snapshot_id = ?").bind(p2.snapshot_id).first();
const cov2 = computeCoverage({ header: h2, rows: b2.rows });
await persistCoverage(db, h2, cov2, { now: iso(T2 + H) });
console.log(`MEASURE step 100: ${b2.rows.length} rows, ${writeStatements} D1 statements to persist, header n_catalogued=${h2.n_catalogued}`);
check("step 2: 100 ranked, the three flagged rows withheld (never ranked)", h2.n_ranked === 100 && h2.n_withheld === 3 && [40, 60, 80].every((i) => b2.rows.find((r) => r.subject_id === ids[i]).row_status === "withheld"));
check("withholding reasons kept at the larger size", ["licence-restricted", "conflicting-sources", "under-correction"].every((r) => b2.rows.some((x) => x.reason === r)));
check("persist cost is one statement per row plus header and publish", writeStatements === b2.rows.length + 3, writeStatements);

const after = await get(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(p1.snapshot_id)}&include=all&limit=500`);
check("expansion leaves the earlier snapshot byte-identical", before.status === 200 && after.status === 200 && before.text === after.text);
const all100 = await get(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(p2.snapshot_id)}&include=all&limit=500`);
check("step 100: include=all succeeds with all 152 rows", all100.status === 200 && JSON.parse(all100.text).data?.length === 152, { status: all100.status });

const mk = cohortMarkers(b1.rows, b2.rows);
check("75 entries marked entered-cohort", mk.entered.length === 75, mk.entered.length);
check("no asset left the cohort", mk.left.length === 0, mk.left);
// Candidate 10 re-priced 990 -> 995 passes candidates 6..9 (5 is a tie at 995, broken by id).
const passed = [6, 7, 8, 9].concat(ids[10] < ids[5] ? [5] : []).map((i) => ids[i]);
check("the re-priced asset is a market move, not cohort growth", mk.market_moves.length === 1 && mk.market_moves[0].subject_id === ids[10], mk.market_moves);
check("assets it passed are displaced (own inputs unchanged), not market moves", mk.displaced.length === passed.length && mk.displaced.every((d) => passed.includes(d.subject_id) && d.to - d.from === 3), mk.displaced);
check("every other ranked asset pushed down only by the 2 larger entrants carries the cohort-growth marker", mk.cohort_growth.length === 24 - passed.length && mk.cohort_growth.every((g) => g.entrants_above === 2 && g.to - g.from === 2), mk.cohort_growth.slice(0, 3));

const mv = coverageMovement(cov1.metrics, cov2.metrics);
// Owner decision (#169, 2026-12-10): every candidate passes inclusion, so with the size cut counted the
// eligible denominator is the whole candidate set: 150 at step 1, 152 at step 2.
check("coverage movement per step: entity 25/150 -> 100/152 (size cut counted)", mv.entity.before.numerator === "25" && mv.entity.before.denominator === "150" && mv.entity.before.ratio === "0.166666" &&
  mv.entity.after.numerator === "100" && mv.entity.after.denominator === "152" && mv.entity.after.ratio === "0.657894", mv.entity);
check("cap-weighted stays not-available without a reference at both steps", mv.cap_weighted.before.status === "not-available" && mv.cap_weighted.after.status === "not-available");
const series = await coverageSeries(db, { cohort: "fungible", metric: "entity" });
check("coverage series shows both steps", series.length === 2);

/* ---- rollback rehearsal ---- */
{
  const cur = JSON.parse((await get("/api/v1/rankings/fungible?limit=500")).text);
  check("current read is the 100 step", cur.data.length === 100 && cur.meta.coverage.snapshot.current_alias === "latest");
  const rolled = JSON.parse((await get("/api/v1/rankings/fungible?limit=500", { currentSnapshotId: { fungible: p1.snapshot_id } })).text);
  check("rollback alias serves the 25 step as current", rolled.data.length === 25 && rolled.meta.coverage.snapshot.snapshot_id === p1.snapshot_id && rolled.meta.coverage.snapshot.current_alias === "pinned");
  const still = await get(`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(p1.snapshot_id)}&include=all&limit=500`, { currentSnapshotId: { fungible: p1.snapshot_id } });
  // The capitalization read follows the same alias (#170): before the fix it
  // served the newest snapshot while rankings served the pinned one.
  const alias = { currentSnapshotId: { fungible: p1.snapshot_id } };
  const capOf = async (i, o) => JSON.parse((await get(`/api/v1/assets/${ids[i]}/capitalization`, o)).text);
  const inBoth = rolled.data[rolled.data.length - 1].subject.subject_id, inBothIdx = ids.indexOf(inBoth);
  const capPinned = await capOf(inBothIdx, alias), capLatest = await capOf(inBothIdx);
  check("rollback alias: the capitalization read serves the pinned snapshot and its rank", capPinned.data.snapshot_id === p1.snapshot_id && capPinned.data.rank === rolled.data.length &&
    capLatest.data.snapshot_id !== p1.snapshot_id, [capPinned.data.snapshot_id, capPinned.data.rank, capLatest.data.snapshot_id]);
  const newcomer = await capOf(150, alias);
  check("rollback alias: an asset ranked only in the newer step reads as not in the pinned snapshot", newcomer.data.snapshot_id !== cur.meta.coverage.snapshot.snapshot_id && newcomer.data.rank == null, newcomer.data);
  // The same rollback, set the way an operator sets it: a Worker variable, through the API's own entry point.
  const { handleV1 } = await import("../worker/handlers/v1/index.js");
  const via = async (path, setting) => { const { error } = console; console.error = () => {}; try { const x = await handleV1(new Request("https://defiscoring.test" + path), { HEALTH_DB: db, ...(setting === undefined ? {} : { RANKING_CURRENT_SNAPSHOTS: setting }) }, {}); return { status: x.status, body: await x.json() }; } finally { console.error = error; } };
  const R = "/api/v1/rankings/fungible?limit=1", snapOf = (x) => x.body.meta?.coverage?.snapshot;
  const set = await via(R, JSON.stringify({ fungible: p1.snapshot_id })), unset = await via(R), blank = await via(R, " ");
  check("rollback setting: the variable pins the current read through the router, and removing it restores the newest",
    snapOf(set).snapshot_id === p1.snapshot_id && snapOf(set).current_alias === "pinned" && [unset, blank].every((x) => snapOf(x).snapshot_id !== p1.snapshot_id && snapOf(x).current_alias === "latest"), [set, unset]);
  const capSet = await via(`/api/v1/assets/${ids[inBothIdx]}/capitalization`, JSON.stringify({ fungible: p1.snapshot_id }));
  check("rollback setting: one asset's capitalization follows it", capSet.body.data.snapshot_id === p1.snapshot_id, capSet);
  const bad = await Promise.all(["{", "[]", "null", '"x"', '{"fungible":3}', '{"fungible":""}', '{"fungibel":"x"}'].map((v) => via(R, v)));
  check("rollback setting: one that cannot be read answers 503, never the newest snapshot", bad.every((x) => x.status === 503 && !snapOf(x)), bad.map((x) => x.status));
  const lost = await via(R, '{"fungible":"snap-that-is-not-there"}');
  check("rollback setting: an unknown snapshot serves no ranking, not the newest", lost.status === 200 && lost.body.data.length === 0 && lost.body.status === "none-yet", lost.body);
  check("rollback alters no published snapshot", still.status === 200 && before.status === 200 && still.text === before.text && (await db.prepare("SELECT COUNT(*) AS n FROM rank_snapshots WHERE status = 'published'").first()).n === 2);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} cohort-expansion checks passed`);
process.exit(failed.length ? 1 : 0);
