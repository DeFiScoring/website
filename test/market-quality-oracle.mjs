// Independent check of the return-series builder and its two features (#512, #177).
//
// Every case is computed twice: by worker/lib/return-series.js and by
// scripts/oracle/market_quality_oracle.py, written in Python from
// docs/data-contracts/market-quality.md. Fixed cases cover each limit exactly
// at, below and above its value, contradictory registry edges, missing and
// unreadable inputs, and prices at the ends of the number range. Seeded random
// cases mix them. Each case is also run with its inputs in reverse order.
// Synthetic data only. Implementation evidence: no limit is proposed here.
//
//   ORACLE_SEED, ORACLE_RANDOM (default 400) change the random cases.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReturnSeries, seriesVolatility, seriesDrawdown } from "../worker/lib/return-series.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 900)));
}

let seed = Number(process.env.ORACLE_SEED || 20261225);
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = (xs) => xs[ri(0, xs.length - 1)];
const chance = (p) => rnd() < p;

const T0 = Date.UTC(2026, 5, 1), H = 3600_000;
const at = (i, minutes = 5) => new Date(T0 + i * H + minutes * 60_000).toISOString();
const NONE = { repeated_stale_max_repeats: null, thin_liquidity_min_volume: null, inflated_volume_max_turnover: null, cross_source_max_deviation: null, cross_source_min_agreeing: null, min_points: 2 };
let seq = 0;
const ob = (i, value_text, extra = {}) => ({ observation_id: `o${String(++seq).padStart(6, "0")}`, subject_id: "asset:a", source_id: "p", observed_at: at(i), value_text, ...extra });
const cases = [];
const add = (id, n, observations, { limits = {}, edges = [], periods = 8760 } = {}) => cases.push({
  id, observations, periods_per_year: periods, limits: { ...NONE, ...limits },
  spec: { subject_id: "asset:a", primary_source: "p", window_start: at(0, 0), window_end: at(n - 1, 0), interval_seconds: 3600, lifecycle_edges: edges },
});
const line = (values, extra) => values.flatMap((v, i) => (v === null ? [] : [ob(i, v, extra)]));
const edge = (from, to, i, extra = {}) => ({ id: `${from}-${to}`, kind: "redenominated_to", from: `asset:${from}`, to: `asset:${to}`, ratio: "10", effective_at: at(i, 0), ...extra });

// ── fixed cases ──────────────────────────────────────────────────────────────
add("clean", 5, line(["100", "120", "90", "130", "65"]));
add("gap-never-bridged", 5, line(["100", null, "50", "51", "52"]));
add("no-observations", 3, []);
add("one-point", 1, line(["5"]), { limits: { min_points: 1 } });
for (const [id, m] of [["below", 4], ["at", 3], ["above", 2], ["zero", 0], ["unset", null]]) add(`min-points-${id}`, 3, line(["1", "2", "3"]), { limits: { min_points: m } });
for (const max of [0, 1, 2, 3]) add(`stale-${max}`, 6, line(["7", "7", "7", "7", "8", "8"]), { limits: { repeated_stale_max_repeats: max } });
add("stale-other-spelling", 4, line(["7", "7.0", "07.00", "7"]), { limits: { repeated_stale_max_repeats: 1 } });
add("stale-run-ends-at-a-gap", 5, line(["7", "7", null, "7", "7"]), { limits: { repeated_stale_max_repeats: 0 } });
for (const v of ["999.99", "1000", "1000.01", "0", "-5"]) add(`volume-${v}`, 3, line(["1", "2", "3"], { volume_text: v }), { limits: { thin_liquidity_min_volume: 1000 } });
for (const v of ["499", "500", "501"]) add(`turnover-${v}`, 3, line(["1", "2", "3"], { volume_text: v, depth_text: "10" }), { limits: { inflated_volume_max_turnover: 50 } });
add("turnover-no-depth", 3, line(["1", "2", "3"], { volume_text: "500", depth_text: "0" }), { limits: { inflated_volume_max_turnover: 0 } });
const CROSS = { cross_source_max_deviation: 0.25, cross_source_min_agreeing: 2 };
for (const v of ["74", "75", "76", "124", "125", "126"]) add(`cross-source-${v}`, 1, [ob(0, v), ob(0, "100", { source_id: "x" }), ob(0, "100", { source_id: "y" })], { limits: CROSS });
for (const v of ["0.89", "0.9", "1.1", "1.11"]) add(`decimal-limit-${v}`, 1, [ob(0, v), ob(0, "1.0", { source_id: "x" }), ob(0, "1.0", { source_id: "y" })], { limits: { ...CROSS, cross_source_max_deviation: 0.1 } });
add("cross-source-largest", 1, [ob(0, "5"), ob(0, "1e308", { source_id: "x" }), ob(0, "1.5e308", { source_id: "y" })], { limits: CROSS });
add("cross-source-one-other", 1, [ob(0, "1"), ob(0, "100", { source_id: "x" })], { limits: CROSS });
add("cross-source-others-disagree", 1, [ob(0, "1"), ob(0, "100", { source_id: "x" }), ob(0, "300", { source_id: "y" })], { limits: CROSS });
add("cross-source-others-zero", 1, [ob(0, "5"), ob(0, "0", { source_id: "x" }), ob(0, "0", { source_id: "y" })], { limits: CROSS });
add("cross-source-other-conflicts", 1, [ob(0, "5"), ob(0, "100", { source_id: "x" }), ob(0, "100", { source_id: "y" }), ob(0, "90", { source_id: "y" })], { limits: CROSS });
for (const [id, v] of [["zero", "0"], ["negative", "-1"], ["empty", ""], ["text", "n/a"], ["hex", "0x10"], ["infinite", "Infinity"], ["nan", "NaN"], ["too-large", "1e999"], ["too-small", "1e-999"], ["missing", null]]) {
  add(`unusable-${id}`, 4, [...line(["1", "2"]), ob(2, v), ob(3, "4")]);
}
add("extreme-range", 4, line(["1e-300", "1e300", "1", "1e-300"]));
add("conflicting-print", 3, [...line(["1", "2", "3"]), ob(1, "2.5")]);
add("same-print-twice", 3, [...line(["1", "2", "3"]), ob(1, "2.0")]);
add("latest-print-counts", 2, [ob(0, "9", { observed_at: at(0, 1) }), ob(0, "1", { observed_at: at(0, 59) }), ob(1, "2")]);
add("interval-edges", 2, [ob(0, "1", { observed_at: at(0, 0) }), ob(1, "2", { observed_at: at(1, 0) }), ob(2, "9", { observed_at: at(2, 0) }), ob(-1, "9", { observed_at: at(0, -1) })]);
for (const p of [0, -1, 1]) add(`periods-${p}`, 4, line(["1", "2", "1", "3"]), { periods: p });
const moved = [...line(["100", "110"]), ob(2, "12", { subject_id: "asset:b" }), ob(3, "13", { subject_id: "asset:b" })];
add("redenomination", 4, moved, { edges: [edge("a", "b", 2)] });
add("overlap", 4, [...moved, ob(2, "120"), ob(1, "11", { subject_id: "asset:b" })], { edges: [edge("a", "b", 2)] });
for (const r of [null, "0", "-1", "x", "0x10", "1e-400", "1e400"]) add(`ratio-${r}`, 4, moved, { edges: [edge("a", "b", 2, { ratio: r })] });
add("ratio-underflow", 3, line(["1e-300", "1", "2"]), { edges: [edge("a", "b", 9, { ratio: "1e100" })] });
add("migration-without-ratio", 4, moved, { edges: [edge("a", "b", 2, { kind: "migrated_to", ratio: null })] });
add("two-steps", 4, [...line(["100"]), ob(1, "11", { subject_id: "asset:b" }), ob(2, "22", { subject_id: "asset:c" }), ob(3, "24", { subject_id: "asset:c" })], { edges: [edge("a", "b", 1), edge("b", "c", 2, { ratio: "0.5" })] });
add("steps-out-of-order", 4, moved, { edges: [edge("a", "b", 2), edge("b", "c", 1)] });
add("edge-undated", 4, moved, { edges: [edge("a", "b", 2, { effective_at: "soon" })] });
add("edge-listed-twice", 4, moved, { edges: [edge("a", "b", 2), edge("a", "b", 2)] });
add("edges-disagree-ratio", 4, moved, { edges: [edge("a", "b", 2), edge("a", "b", 2, { ratio: "100" })] });
add("edges-disagree-date", 4, moved, { edges: [edge("a", "b", 2), edge("a", "b", 3)] });
add("edges-one-undated", 4, moved, { edges: [edge("a", "b", 2), edge("a", "b", 2, { effective_at: null })] });
add("edges-one-without-ratio", 4, moved, { edges: [edge("a", "b", 2, { ratio: "1" }), edge("a", "b", 2, { ratio: null })] });
add("edges-two-successors", 4, moved, { edges: [edge("a", "b", 2), edge("a", "c", 2)] });
const FIXED = cases.length;

// ── random cases ─────────────────────────────────────────────────────────────
const limit = (xs) => (chance(0.4) ? null : pick(xs));
for (let k = 0; k < Number(process.env.ORACLE_RANDOM || 400); k++) {
  const n = ri(1, 9), observations = [];
  const edges = chance(0.6) ? [] : [edge("a", "b", ri(-1, n + 1), { ratio: pick(["10", "0.1", "3", "1", null]), kind: pick(["redenominated_to", "migrated_to"]) })];
  if (edges.length && chance(0.4)) edges.push(edge(pick(["a", "b"]), pick(["b", "c"]), ri(-1, n + 1), { ratio: pick(["10", "2", null]) }));
  for (let i = 0; i < n; i++) for (const source_id of ["p", "x", "y", "z"]) {
    for (let j = ri(chance(0.2) ? 0 : 1, chance(0.15) ? 2 : 1); j > 0; j--) {
      observations.push(ob(i, chance(0.03) ? pick(["0", "-3", "", "1e-310", "1e308"]) : pick(["100", "100.0", "101", "110", "95", "250", String(ri(1, 9999) / 100)]), {
        source_id, subject_id: chance(0.75) || !edges.length ? "asset:a" : pick(["asset:b", "asset:c"]), observed_at: at(i, pick([0, 5, 5, 59])),
        ...(chance(0.7) ? { volume_text: String(pick([10, 100, 101, 5000, 0.03, 10.1])) } : {}), ...(chance(0.7) ? { depth_text: String(pick([0, 1, 10, 0.1])) } : {}),
      }));
    }
  }
  add(`random-${k}`, n, observations, { edges: edges.filter((e) => e.from !== e.to), periods: pick([365, 8760]), limits: {
    repeated_stale_max_repeats: limit([0, 1, 2]), thin_liquidity_min_volume: limit([100, 101]), inflated_volume_max_turnover: limit([0.3, 10, 101, 500]),
    cross_source_max_deviation: limit([0, 0.05, 0.1, 0.5]), cross_source_min_agreeing: limit([0, 1, 2, 3]), min_points: limit([0, 1, 2, 4]) } });
}

// ── both implementations ─────────────────────────────────────────────────────
function library(c, reverse) {
  const order = (xs) => (reverse ? [...xs].reverse() : xs);
  const config = { version: "oracle", change_ref: "test/market-quality-oracle.mjs", limits: c.limits };
  const s = buildReturnSeries({ ...c.spec, lifecycle_edges: order(c.spec.lifecycle_edges), config }, order(c.observations));
  const v = seriesVolatility(s, { periods_per_year: c.periods_per_year }), d = seriesDrawdown(s);
  return {
    id: c.id, expressed_in: s.expressed_in, state: s.state,
    points: s.points.map((p) => ({ state: p.state, flags: [...p.flags].sort(), volume_flags: p.volume_flags ?? [], value: p.value })),
    returns: s.returns.map((r) => [(Date.parse(r.to) - T0) / H, r.log_return]),
    volatility: v.state === "assessed" ? v.realized_volatility : null, drawdown: d.state === "assessed" ? d.max_drawdown : null,
  };
}
const near = (a, b) => a === b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-12 + 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
function difference(a, b, at = "") {
  if (typeof a === "number" && typeof b === "number") return near(a, b) ? null : `${at}: ${a} / ${b}`;
  if (a && b && typeof a === "object" && typeof b === "object") {
    if (Object.keys(a).length !== Object.keys(b).length) return `${at}: ${JSON.stringify(a)} / ${JSON.stringify(b)}`;
    for (const k of Object.keys(a)) { const d = difference(a[k], b[k], `${at}.${k}`); if (d) return d; }
    return null;
  }
  return a === b ? null : `${at}: ${JSON.stringify(a)} / ${JSON.stringify(b)}`;
}
const run = spawnSync("python3", [path.join(ROOT, "scripts/oracle/market_quality_oracle.py")], { input: JSON.stringify({ cases }), encoding: "utf8", maxBuffer: 1 << 28 });
check("the reference ran on every case", run.status === 0, run.stderr);
const reference = run.status === 0 ? JSON.parse(run.stdout) : [];
const compare = (from, to, reverse) => cases.slice(from, to).flatMap((c, i) => { const d = difference(library(c, reverse), reference[from + i] ?? {}); return d ? [`${c.id}${d}`] : []; });
for (let i = 0; i < FIXED; i++) { const d = [...compare(i, i + 1, false), ...compare(i, i + 1, true)]; check(`fixed: ${cases[i].id}`, d.length === 0, d); }
for (const [name, reverse] of [["as listed", false], ["in reverse order", true]]) {
  const d = compare(FIXED, cases.length, reverse);
  check(`${cases.length - FIXED} random cases agree, inputs ${name}`, d.length === 0, [d.length, d.slice(0, 6)]);
}
const all = reference.flatMap((r) => r.points);
for (const f of ["repeated_stale", "thin_liquidity", "cross_source_outlier", "lifecycle_break", "conflicting_value", "unusable_value"]) {
  check(`the random cases reach ${f}`, reference.slice(FIXED).some((r) => r.points.some((p) => p.flags.includes(f))));
}
check("the comparison notices a difference", difference(library(cases[0], false), { ...reference[0], drawdown: 0.4 }) !== null && all.length > 0);
console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
