/* Independent check of #169/#170: first 25 and the step to 100 from ONE frozen
 * set of inputs. Standalone: `node test/cohort-replay-oracle.mjs`.
 *
 * Session 04 owns selection (worker/lib/cohort-selection.js, #404) and
 * expansion (worker/lib/cohort-expansion.js, #408). This file only checks
 * them from outside, using its own synthetic universe and its own exact
 * arithmetic. Their modules are loaded when present (integrated); when they
 * are absent every line is SKIP, never PASS. Nothing here is live data.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NEED = ["worker/lib/cohort-selection.js", "worker/lib/cohort-expansion.js", "worker/lib/rank-snapshot.js", "worker/lib/coverage.js", "migrations/0037_coverage_metrics.sql"];
const missing = NEED.filter((p) => !fs.existsSync(path.join(root, p)));
if (missing.length) {
  for (const n of ["independent top 25", "top 25 of 100 is the 25 (one frozen input set)", "frozen snapshot: stored hash verifies and replays",
    "replay detects a changed input", "25 → 100 markers: 75 entered, none left, no rank change in the first 25", "approval prerequisites refuse the step",
    "coverage of the frozen snapshots against the #167 oracle arithmetic"]) console.log(`SKIP  [integrated] ${n}  (absent: ${missing.join(", ")})`);
  console.log("\n0/0 passed, 7 skipped");
  process.exit(0);
}

const imp = (p) => import(pathToFileURL(path.join(root, p)).href);
const { selectCohort } = await imp("worker/lib/cohort-selection.js");
const { evaluateGates, cohortMarkers, UNSET_GATES, GATES } = await imp("worker/lib/cohort-expansion.js");
const RS = await imp("worker/lib/rank-snapshot.js");
// Declared, unstored inputs: the #589 reconciliation precondition is switched off explicitly on each persist below.
const { computeCoverage } = await imp("worker/lib/coverage.js");
const { D1 } = await import("./d1.mjs");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + "[integrated] " + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------------------------------------------------------------- one frozen universe
 * 140 candidates, seeded. Mixed decimals (6, 9, 18), prices with up to 8 dp,
 * a cap tie straddling rank 25/26 and another straddling 100/101, larger
 * candidates that are excluded, unranked, pending, flagged or missing supply. */
const T = "2026-12-01T00:00:00.000Z", OBS = "2026-11-30T23:55:00.000Z";
const sid = (n) => "ast_" + String(n).padStart(26, "0");
let seed = 0x5eed09;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const DECS = [6, 9, 18];
const cands = [];
for (let n = 1; n <= 140; n++) {
  const decimals = DECS[n % 3];
  const whole = BigInt(1_000_000 + Math.floor(rnd() * 9_000_000));
  const price = `${1 + Math.floor(rnd() * 500)}.${String(Math.floor(rnd() * 1e8)).padStart(8, "0")}`;
  cands.push({
    n, subject: { subject_type: "asset", subject_id: sid(n) }, inclusion: { decision: "included", reasons: [] },
    price: { amount: price, currency: "USD", observed_at: OBS },
    supply: { base: (whole * 10n ** BigInt(decimals)).toString(), decimals, observed_at: OBS },
    inputs: { price_obs_id: `p${n}`, supply_obs_id: `s${n}` },
  });
}
// The biggest caps belong to candidates that must not be ranked.
const big = (c, mult) => { c.price.amount = String(100000 * mult); };
big(cands[0], 9); cands[0].inclusion = { decision: "excluded", reasons: ["spam-name"] };
big(cands[1], 8); cands[1].inclusion = { decision: "unranked", reasons: ["no-market"] };
big(cands[2], 7); cands[2].inclusion = { decision: "pending", reasons: [] };
big(cands[3], 6); cands[3].flags = { unreconciled: true };
big(cands[4], 5); delete cands[4].supply;
// A small excluded candidate: below any cut-off, so never in the queue.
cands[139].inclusion = { decision: "excluded", reasons: ["inclusion-policy"] }; cands[139].price.amount = "0.00000001";

/* ---------------------------------------------------------------- oracle arithmetic (no cap-math) */
const capOf = (c) => {
  if (!c.price || !c.supply) return null;
  const [i, f = ""] = c.price.amount.split(".");
  // value × 10^(decimals + fdigits)
  return { int: BigInt(c.supply.base) * BigInt(i + f), scale: c.supply.decimals + f.length };
};
const norm = (q, S) => q.int * 10n ** BigInt(S - q.scale);
const S = 40;
const rankable = (c) => c.inclusion.decision === "included" && !Object.values(c.flags || {}).some(Boolean) && capOf(c);
function oracleTop(cs, size) {
  return cs.filter(rankable).map((c) => ({ id: c.subject.subject_id, v: norm(capOf(c), S) }))
    .sort((a, b) => (a.v > b.v ? -1 : a.v < b.v ? 1 : a.id < b.id ? -1 : 1)).slice(0, size).map((x) => x.id);
}
// Force exact ties across 25/26 and 100/101 (equal value, ids decide).
function forceTie(cs, at) {
  const order = oracleTop(cs, 140);
  const [a, b] = [cs.find((c) => c.subject.subject_id === order[at - 1]), cs.find((c) => c.subject.subject_id === order[at])];
  b.price = { ...a.price }; b.supply = { ...a.supply };
  return [a.subject.subject_id, b.subject.subject_id].sort();
}
const tie25 = forceTie(cands, 25), tie100 = forceTie(cands, 100);

const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
const input = (sel) => ({ cohort_id: "fungible", snapshot_at: T, max_observation_age_s: 86400, policies: POL, crawl: { complete: true }, members: sel.members });

/* ---------------------------------------------------------------- selection */
const sel25 = selectCohort(cands, { size: 25 });
const want25 = oracleTop(cands, 25);
check("independent top 25: same ids, same order, by exact cap with ties by subject_id", same(sel25.selected, want25), { got: sel25.selected.slice(0, 5), want: want25.slice(0, 5) });
check("tie straddling 25/26 is broken by subject_id (lower id in, higher id out)",
  sel25.selected.includes(tie25[0]) && !sel25.selected.includes(tie25[1]), tie25);
check("queue: the five larger ineligible candidates, each with a reason; the small excluded one is absent",
  same(sel25.queue.map((q) => q.subject_id), [1, 2, 3, 4, 5].map(sid)) && sel25.queue.every((q) => q.reason) && !sel25.queue.some((q) => q.subject_id === sid(140)), sel25.queue);
const shuffled = [...cands].reverse();
check("input order does not change the selection", same(selectCohort(shuffled, { size: 25 }).selected, sel25.selected));

const sel100 = selectCohort(cands, { size: 100 });
check("top 25 of 100 is the 25, in the same order (one frozen input set)", same(sel100.selected.slice(0, 25), sel25.selected));
check("independent top 100, including the tie straddling 100/101", same(sel100.selected, oracleTop(cands, 100))
  && sel100.selected.includes(tie100[0]) && !sel100.selected.includes(tie100[1]), tie100);

/* ---------------------------------------------------------------- frozen snapshot + replay */
const db = new D1(path.join(root, "migrations"));
const b25 = await RS.buildSnapshot(input(sel25));
const p25 = await RS.persistSnapshot(db, b25, { now: T, reconcile: false });
const frozen = await RS.loadSnapshot(db, p25.snapshot_id);
check("frozen snapshot: published, stored hash verifies, 25 ranked in the selected order",
  p25.result === "applied" && frozen.hash_verified && frozen.header.status === "published"
  && same(frozen.rows.filter((r) => r.row_status === "ranked").map((r) => r.subject_id), sel25.selected), { p25, hv: frozen.hash_verified });
const rp = await RS.replaySnapshot({ input: input(sel25), header: { content_hash: frozen.header.content_hash }, rows: frozen.rows });
check("replay from the archived inputs reproduces the frozen hash", rp.match, { e: rp.expected, a: rp.actual });
{
  const changed = structuredClone(input(sel25));
  const m = changed.members.find((x) => x.subject_id === sel25.selected[24]);
  m.price = { ...m.price, amount: m.price.amount + "1" };
  const bad = await RS.replaySnapshot({ input: changed, header: { content_hash: frozen.header.content_hash }, rows: frozen.rows });
  check("replay detects a one-digit change in one archived price, and the diff names that subject",
    !bad.match && JSON.stringify(bad.diff).includes(sel25.selected[24]), bad.diff && Object.keys(bad.diff));
}
check("rebuilding the same snapshot is a no-op; a different build for the same time is refused",
  (await RS.persistSnapshot(db, b25, { now: T, reconcile: false })).result === "no-op"
  && (await RS.persistSnapshot(db, await RS.buildSnapshot(input(sel100)), { now: T, reconcile: false })).result === "rejected-conflict");

/* ---------------------------------------------------------------- 25 → 100 from the same inputs */
// A day later with the same observations: the age budget covers the gap, as in #408.
const b100 = await RS.buildSnapshot({ ...input(sel100), snapshot_at: "2026-12-02T00:00:00.000Z", max_observation_age_s: 2 * 86400 });
const mk = cohortMarkers(frozen.rows, b100.rows);
check("25 → 100 markers: 75 entered, none left, no market move, no rank change in the first 25",
  mk.entered.length === 75 && mk.left.length === 0 && mk.market_moves.length === 0 && mk.displaced.length === 0 && mk.cohort_growth.length === 0,
  { e: mk.entered.length, l: mk.left.length, m: mk.market_moves.length, d: mk.displaced.length, g: mk.cohort_growth.length });

/* ---------------------------------------------------------------- approval prerequisites */
{
  const unset = evaluateGates({ from: 25, to: 100, measured: [] });
  check("unset gates refuse the step and name every gate plus the period",
    unset.status === "refused" && same(unset.failing.map((f) => f.gate).sort(), [...Object.keys(GATES), "period"].sort())
    && unset.failing.every((f) => f.reason === "gate-not-set"), unset.failing);
  // Thresholds below are placeholders that exist only to drive the function;
  // they are not proposed values (#170: gate values come from a measured baseline).
  const gates = Object.fromEntries(Object.keys(GATES).map((k) => [k, "1"]));
  const m = (over = {}) => ({ period_end: T, ...Object.fromEntries(Object.keys(GATES).map((k) => [k, "0"])), ...over });
  check("one measured period when two are required → refused",
    evaluateGates({ from: 25, to: 100, measured: [m()], gates, minPeriods: 2 }).failing.some((f) => f.reason === "not-enough-measured-periods"));
  check("a metric missing in any period → refused as not-measured",
    evaluateGates({ from: 25, to: 100, measured: [m(), m({ subrequests: undefined })], gates, minPeriods: 2 }).failing.some((f) => f.reason === "not-measured"));
  check("every gate met in every period → gates-met (the only way to proceed)",
    evaluateGates({ from: 25, to: 100, measured: [m(), m()], gates, minPeriods: 2 }).status === "gates-met");
  check("defaults never supply a number: UNSET_GATES is all null", Object.values(UNSET_GATES).every((v) => v === null));
}

/* ---------------------------------------------------------------- coverage of both steps (#167 arithmetic, by hand) */
{
  // Catalogued 140 at both sizes; the included, withheld and cut counts are taken from the fixture below.
  const included = cands.filter((c) => c.inclusion.decision === "included").length;          // ranked + withheld + outside-cohort-size
  const withheld = cands.filter((c) => c.inclusion.decision === "included" && !rankable(c)).length; // flagged + no supply
  const floor6 = (n, d) => { const q = (BigInt(n) * 1_000_000n) / BigInt(d); return `${q / 1_000_000n}.${String(q % 1_000_000n).padStart(6, "0")}`; };
  for (const [b, size] of [[b25, 25], [b100, 100]]) {
    const cov = computeCoverage({ header: b.header, rows: b.rows });
    const e = cov.metrics.find((x) => x.chain === "*" && x.metric === "entity");
    // Owner decision (#169, 2026-12-10; coverage rules 1.1.0): candidates that
    // pass inclusion but fall outside the cohort size count in the eligible
    // denominator, so eligible = every included candidate (ranked + withheld +
    // outside-cohort-size) and the size cut shows in the headline ratio.
    check(`coverage at ${size}: entity ${size}/${included} = ${floor6(size, included)}; catalogued 140; the size cut is in the denominator`,
      e.numerator === String(size) && e.denominator === String(included) && e.ratio === floor6(size, included) && b.header.n_catalogued === 140 &&
      e.remainder?.["excluded:outside-cohort-size"] === included - withheld - size, e);
    // The cut also stays visible in the catalogued remainder.
    const c = cov.metrics.find((x) => x.chain === "*" && x.metric === "entity_catalogued");
    const cut = included - withheld - size;
    check(`coverage at ${size}: the ${cut} rankable candidates cut by size are visible as excluded:outside-cohort-size in the catalogued remainder`,
      c.remainder?.["excluded:outside-cohort-size"] === cut, c.remainder);
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed (integrated against #404/#408 when present)`);
process.exit(failed ? 1 : 0);
