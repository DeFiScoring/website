/* Independent small-network stress oracles (INT-047, DeFiScoring/website#1115).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * Exact BigInt rational oracles for three synthetic stress families:
 *   contagion  Eisenberg–Noe (2001) clearing payments on a liabilities matrix,
 *              with optional liabilities to creditors outside the network;
 *   liquidity  a fire-sale spiral: banks sell an illiquid asset at one uniform
 *              clearing price read from a step ladder (price impact);
 *   solvency   capital depletion under per-asset price shocks, with a
 *              capital-ratio threshold.
 * Plus two helpers used by the cross-checks: ladderProceeds (a sale walked
 * down a ladder, each level at its own price) and solvencyCriticalShock.
 *
 * These are ORACLES FOR CHECKING. They share no code with
 * validation/lib/liquidation-cascade.js, scripts/validation/stress-propagation.mjs
 * or worker/lib/model-compare.js, and replace none of them. The rational
 * helpers are those of INT-044 (tools/intel/lib/numref.js, #1112) under the
 * short names of ./invariants.js, and share no code with those either. Outputs are exact scenario results for stated synthetic inputs and
 * rules: not probabilities, forecasts or expected losses.
 *
 * numref has no clearing vector and no fire sale, so those rules are stated
 * here only. The INT-045 fixtures (#1113) describe tokens, a pool and a bridge,
 * not a network of banks, so every network here is synthetic.
 *
 * Every oracle first takes a plain-data snapshot of its params
 * (JSON.parse(JSON.stringify(params)) inside try/catch), validates that
 * snapshot (validateParams) and computes only from it. Invalid input, including
 * a getter or Proxy that throws, a cycle, a BigInt, a sparse-array hole or an
 * unknown key, returns { state: "invalid", problems } rather than throwing.
 * Pure: no I/O, no clock, no randomness.
 */
import { q, qAdd, qSub, qMul, qDiv, qCmp, qSum } from "./invariants.js";

export const ORACLES_VERSION = "stress-oracles/1";
export const FAMILIES = Object.freeze(["contagion", "liquidity", "solvency"]);
export const BOUNDS = Object.freeze({
  min_nodes: 3, max_nodes: 8, value_max: "1000000000000", max_scale: 18, max_fraction_digits: 24,
  max_denominator_lcm_digits: 30, max_ladder_levels: 4, max_assets: 3,
  id_pattern: "^[A-Za-z][A-Za-z0-9_]{0,15}$",
  ranges: Object.freeze({
    value: "[0, value_max]",
    shock: "[0, 1]",
    "liquidity.price": "(0, value_max]",
    "liquidity.ladder.quantity": "(0, value_max]",
    "liquidity.ladder.price_fraction": "(0, 1], non-increasing from level to level",
    "liquidity.floor_fraction": "(0, last price_fraction]",
    "solvency.prices": "(0, value_max]",
    "solvency.threshold": "[0, 1)",
  }),
});
export const BASIS = "exact scenario result for the stated synthetic inputs and rules; not a probability, forecast or expected loss";

const ZERO = q(0n), ONE = q(1n);
const VALUE_MAX = q(BigInt(BOUNDS.value_max));
const ID_RE = new RegExp(BOUNDS.id_pattern);
const DEC_RE = /^(\d+)(?:\.(\d+))?$/;
const FRAC_RE = /^(\d+)\/(\d+)$/;

// ---------------------------------------------------------------- values

/**
 * Parse a non-negative exact INPUT value: "12", "0.25" (≤ 18 places, ≤ 30
 * integer digits) or "3/7" (numerator and denominator ≤ 24 digits each).
 * Returns null when not one. Bounded on purpose: it is the input parser.
 * Oracle outputs can be longer; read them with parseCanonical.
 */
export function parseValue(x) {
  if (typeof x !== "string") return null;
  let m = DEC_RE.exec(x);
  if (m) {
    const f = m[2] ?? "";
    if (f.length > BOUNDS.max_scale || m[1].length > 30) return null;
    return q(BigInt(m[1] + f), 10n ** BigInt(f.length));
  }
  m = FRAC_RE.exec(x);
  if (m && m[1].length <= BOUNDS.max_fraction_digits && m[2].length <= BOUNDS.max_fraction_digits && BigInt(m[2]) > 0n) return q(BigInt(m[1]), BigInt(m[2]));
  return null;
}

/** Canonical exact string: a terminating decimal without trailing zeros when the reduced denominator is 2^a·5^b, else "n/d". */
export function fmtQ(x) {
  let d = x.d, twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d !== 1n) return `${x.n}/${x.d}`;
  const places = Math.max(twos, fives);
  const scaled = (x.n * 10n ** BigInt(places)) / x.d;
  const neg = scaled < 0n, digits = (neg ? -scaled : scaled).toString().padStart(places + 1, "0");
  const body = places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
  return (neg ? "-" : "") + body;
}
const CANON_DEC_RE = /^(-?)(\d+)(?:\.(\d+))?$/;
const CANON_FRAC_RE = /^(-?)(\d+)\/(\d+)$/;
/**
 * Parse a canonical OUTPUT value (what fmtQ emits, signed, any length):
 * "-12", "0.000000000000000000000000000000000001" or "-5435…/7…". No length
 * bound: an oracle's own outputs (e.g. 36-place assets_after from 18-place
 * inputs, or long clearing fractions) must read back. Returns null when not one.
 */
export function parseCanonical(s) {
  if (typeof s !== "string") return null;
  let m = CANON_DEC_RE.exec(s);
  if (m) {
    const f = m[3] ?? "";
    const v = BigInt(m[2] + f);
    return q(m[1] ? -v : v, 10n ** BigInt(f.length));
  }
  m = CANON_FRAC_RE.exec(s);
  if (m && BigInt(m[3]) > 0n) { const v = BigInt(m[2]); return q(m[1] ? -v : v, BigInt(m[3])); }
  return null;
}
/** Exact equality of two value strings (or rationals) after reduction; reads any canonical output (parseCanonical). */
export const sameValue = (a, b) => {
  const x = typeof a === "string" ? parseCanonical(a) : a, y = typeof b === "string" ? parseCanonical(b) : b;
  return x != null && y != null && typeof x === "object" && typeof y === "object" && qCmp(x, y) === 0;
};
/** A signed INPUT value (bounded like parseValue). Kept for callers that parse inputs; outputs need parseCanonical. */
function parseSigned(s) {
  if (typeof s !== "string") return null;
  const neg = s.startsWith("-"), v = parseValue(neg ? s.slice(1) : s);
  return v && neg ? q(-v.n, v.d) : v;
}
export { parseSigned };

const qMin = (a, b) => (qCmp(a, b) <= 0 ? a : b);
const qMax = (a, b) => (qCmp(a, b) >= 0 ? a : b);
const isPos = (a) => a.n > 0n;
const byId = (ids, f) => Object.fromEntries(ids.map((id, i) => [id, f(i)]));
const sortedIds = (ids, keep) => ids.filter((_, i) => keep(i)).sort();

// ---------------------------------------------------------------- validation

const SHAPES = Object.freeze({
  contagion: ["nodes", "external_assets", "shock", "liabilities", "external_liabilities"],
  liquidity: ["nodes", "cash", "holdings", "withdrawals", "price", "ladder", "floor_fraction"],
  solvency: ["nodes", "assets", "prices", "holdings", "liabilities", "shock", "threshold"],
});
export const PARAM_FIELDS = SHAPES;

/**
 * A plain-data snapshot of `params`: JSON.parse(JSON.stringify(params)) inside
 * try/catch. Getters run once, so a value cannot change between validation and
 * use; sparse-array holes, NaN and Infinity become null (then refused); a
 * throwing getter or Proxy, a cycle or a BigInt is reported, never thrown.
 * Returns { ok: true, value } or { ok: false, problem }.
 */
export function snapshotParams(params) {
  let text;
  try { text = JSON.stringify(params); } catch { return { ok: false, problem: "params could not be read as plain JSON data (a getter or Proxy threw, a cycle, or a BigInt)" }; }
  if (typeof text !== "string") return { ok: false, problem: "params must be an object" };
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false, problem: "params could not be read as plain JSON data" }; }
}

const gcdBig = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };

/**
 * Problems with a family's params ([] when valid). Validates a snapshot
 * (snapshotParams), never the live object. Enforces the bounds: 3–8 nodes,
 * unique ids matching id_pattern, non-negative exact values ≤ value_max,
 * fractions with ≤ 24-digit parts, the least common multiple of every reduced
 * denominator ≤ 30 digits, the open and closed ranges in BOUNDS.ranges, no
 * self-loop, ladder 1–4 levels best first with only { quantity, price_fraction },
 * 1–3 assets. Arrays are read by index (i < length), so a hole is refused.
 */
export function validateParams(family, params) {
  if (!FAMILIES.includes(family)) return [`family must be one of ${FAMILIES.join(", ")}`];
  const snap = snapshotParams(params);
  if (!snap.ok) return [snap.problem];
  return checkSnapshot(family, snap.value);
}

function checkSnapshot(family, params) {
  const p = [];
  if (!params || typeof params !== "object" || Array.isArray(params)) return ["params must be an object"];
  const extra = Object.keys(params).filter((k) => !SHAPES[family].includes(k));
  if (extra.length) p.push(`unknown params: ${extra.join(", ")}`);
  const nodes = params.nodes;
  if (!Array.isArray(nodes)) return [...p, "nodes must be an array"];
  const n = nodes.length;
  if (n < BOUNDS.min_nodes || n > BOUNDS.max_nodes) p.push(`nodes: ${n} nodes, must be ${BOUNDS.min_nodes}–${BOUNDS.max_nodes}`);
  else {
    let badId = false;
    for (let i = 0; i < n; i++) if (typeof nodes[i] !== "string" || !ID_RE.test(nodes[i])) badId = true;
    if (badId) p.push("nodes: ids must match " + ID_RE);
    if (new Set(nodes).size !== n) p.push("nodes: duplicate id");
  }
  let lcm = 1n;
  const val = (path, x, { max = VALUE_MAX, min = ZERO, minOpen = false } = {}) => {
    const v = parseValue(x);
    if (v == null) { p.push(`${path}: not a non-negative exact value (decimal ≤ ${BOUNDS.max_scale} places or n/d with ≤ ${BOUNDS.max_fraction_digits}-digit parts): ${JSON.stringify(x)?.slice(0, 40)}`); return null; }
    if (qCmp(v, max) > 0) p.push(`${path}: above ${fmtQ(max)}`);
    if (minOpen ? qCmp(v, min) <= 0 : qCmp(v, min) < 0) p.push(`${path}: must be ${minOpen ? ">" : "≥"} ${fmtQ(min)}`);
    if (lcm.toString().length <= BOUNDS.max_denominator_lcm_digits) lcm = (lcm / gcdBig(lcm, v.d)) * v.d;
    return v;
  };
  const isMatrix = (a, rows, cols) => {
    if (!Array.isArray(a) || a.length !== rows) return false;
    for (let i = 0; i < rows; i++) if (!Array.isArray(a[i]) || a[i].length !== cols) return false;
    return true;
  };
  const vec = (key, opts) => {
    const a = params[key];
    if (!Array.isArray(a) || a.length !== n) { p.push(`${key}: must be an array of ${n} values`); return null; }
    const out = [];
    for (let i = 0; i < a.length; i++) out.push(val(`${key}[${i}]`, a[i], opts));
    return out;
  };
  if (family === "contagion") {
    vec("external_assets"); vec("shock", { max: ONE }); vec("external_liabilities");
    const L = params.liabilities;
    if (!isMatrix(L, n, n)) p.push(`liabilities: must be a ${n}×${n} matrix`);
    else for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const v = val(`liabilities[${i}][${j}]`, L[i][j]);
      if (i === j && v && isPos(v)) p.push(`liabilities[${i}][${i}]: self-loop (a node cannot owe itself)`);
    }
  } else if (family === "liquidity") {
    vec("cash"); vec("holdings"); vec("withdrawals");
    val("price", params.price, { minOpen: true });
    const ladder = params.ladder;
    if (!Array.isArray(ladder) || !ladder.length || ladder.length > BOUNDS.max_ladder_levels) p.push(`ladder: 1–${BOUNDS.max_ladder_levels} levels`);
    else {
      const fr = [];
      for (let i = 0; i < ladder.length; i++) {
        const l = ladder[i];
        if (!l || typeof l !== "object" || Array.isArray(l)) { p.push(`ladder[${i}]: { quantity, price_fraction }`); fr.push(null); continue; }
        const unknown = Object.keys(l).filter((k) => k !== "quantity" && k !== "price_fraction");
        if (unknown.length) p.push(`ladder[${i}]: unknown keys: ${unknown.join(", ")}`);
        val(`ladder[${i}].quantity`, l.quantity, { minOpen: true });
        fr.push(val(`ladder[${i}].price_fraction`, l.price_fraction, { max: ONE, minOpen: true }));
      }
      if (fr.every(Boolean)) {
        for (let i = 1; i < fr.length; i++) if (qCmp(fr[i - 1], fr[i]) < 0) { p.push("ladder: levels must be best first (price_fraction non-increasing)"); break; }
        val("floor_fraction", params.floor_fraction, { max: fr[fr.length - 1], minOpen: true });
      } else p.push("floor_fraction: not checked until every ladder price_fraction is valid");
    }
  } else {
    const assets = params.assets;
    const k = Array.isArray(assets) ? assets.length : 0;
    let badAsset = !k || k > BOUNDS.max_assets;
    if (!badAsset) {
      for (let i = 0; i < k; i++) if (typeof assets[i] !== "string" || !ID_RE.test(assets[i])) badAsset = true;
      if (new Set(assets).size !== k) badAsset = true;
    }
    if (badAsset) p.push(`assets: 1–${BOUNDS.max_assets} unique ids`);
    const kv = (key, opts) => {
      const a = params[key];
      if (!Array.isArray(a) || a.length !== k) { p.push(`${key}: must be an array of ${k} values (one per asset)`); return; }
      for (let i = 0; i < a.length; i++) val(`${key}[${i}]`, a[i], opts);
    };
    kv("prices", { minOpen: true }); kv("shock", { max: ONE });
    vec("liabilities");
    const H = params.holdings;
    if (!isMatrix(H, n, k)) p.push(`holdings: must be a ${n}×${k} matrix`);
    else for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) val(`holdings[${i}][${j}]`, H[i][j]);
    const t = val("threshold", params.threshold, { max: ONE });
    if (t && qCmp(t, ONE) === 0) p.push("threshold: must be < 1");
  }
  if (lcm.toString().length > BOUNDS.max_denominator_lcm_digits) p.push(`values: the least common multiple of the denominators has more than ${BOUNDS.max_denominator_lcm_digits} digits (mixing many unrelated fractions makes exact arithmetic slow); use fewer distinct denominators`);
  return p;
}

/** Snapshot, then validate: { params } (the snapshot, the only thing an oracle computes from) or { problems }. */
function prepare(family, params) {
  const snap = snapshotParams(params);
  if (!snap.ok) return { problems: [snap.problem] };
  const problems = checkSnapshot(family, snap.value);
  return problems.length ? { problems } : { params: snap.value };
}

const invalid = (problems) => ({ version: ORACLES_VERSION, state: "invalid", problems });

// ---------------------------------------------------------------- exact linear solve

/** Solve A·x = b exactly (Gauss–Jordan, rationals). Returns null when A is singular. */
export function solveExact(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = -1;
    for (let r = c; r < n; r++) if (M[r][c].n !== 0n) { piv = r; break; }
    if (piv < 0) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    const inv = qDiv(ONE, M[c][c]);
    M[c] = M[c].map((x) => qMul(x, inv));
    for (let r = 0; r < n; r++) {
      if (r === c || M[r][c].n === 0n) continue;
      const f = M[r][c];
      M[r] = M[r].map((x, j) => qSub(x, qMul(f, M[c][j])));
    }
  }
  return M.map((row) => row[n]);
}

// ---------------------------------------------------------------- contagion (Eisenberg–Noe)

/**
 * Exact parsed contagion system: shocked external assets e', obligations L, external obligations b, totals pbar.
 * Helper: assumes params that validateParams accepted (as do liquiditySystem, solvencySystem, clearingMap and
 * clearingIterate); the oracles are the entry points that refuse invalid input.
 */
export function contagionSystem(params) {
  const n = params.nodes.length;
  const e = params.external_assets.map((x, i) => qMul(parseValue(x), qSub(ONE, parseValue(params.shock[i]))));
  const L = params.liabilities.map((r) => r.map(parseValue));
  const b = params.external_liabilities.map(parseValue);
  const pbar = L.map((row, i) => qAdd(qSum(row), b[i]));
  // inflow_i(p) = Σ_j L_ji · p_j / pbar_j   (pro rata: j pays each creditor the same fraction of what it owes)
  const inflow = (p, i) => {
    let s = ZERO;
    for (let j = 0; j < n; j++) if (isPos(L[j][i])) s = qAdd(s, qDiv(qMul(L[j][i], p[j]), pbar[j]));
    return s;
  };
  return { n, e, L, b, pbar, inflow };
}

/** Φ(p)_i = min(pbar_i, e'_i + Σ_j Π_ji p_j): the Eisenberg–Noe clearing map. */
export function clearingMap(sys, p) {
  return p.map((_, i) => qMin(sys.pbar[i], qAdd(sys.e[i], sys.inflow(p, i))));
}

/** Φ^k(pbar): plain fixed-point iteration from full payment downward (monotone non-increasing in k). */
export function clearingIterate(params, k) {
  const sys = contagionSystem(params);
  let p = sys.pbar.slice();
  for (let t = 0; t < k; t++) p = clearingMap(sys, p);
  return p;
}

/**
 * Uniqueness flag: "guaranteed" when every set closed under obligations
 * (the risk orbit of each node with obligations) contains a node with positive
 * shocked external assets, positive external obligations, or no obligations
 * at all (value enters or leaves circulation there). This is a sufficient
 * condition (Eisenberg–Noe regularity with outside creditors read as a sink);
 * otherwise "not_guaranteed" and the oracle returns the GREATEST clearing vector.
 */
export function contagionUniqueness(sys) {
  for (let i = 0; i < sys.n; i++) {
    if (!isPos(sys.pbar[i])) continue;
    const seen = new Set([i]), stack = [i];
    let ok = false;
    while (stack.length && !ok) {
      const u = stack.pop();
      if (isPos(sys.e[u]) || isPos(sys.b[u]) || !isPos(sys.pbar[u])) ok = true;
      for (let v = 0; v < sys.n; v++) if (isPos(sys.L[u][v]) && !seen.has(v)) { seen.add(v); stack.push(v); }
    }
    if (!ok) return "not_guaranteed";
  }
  return "guaranteed";
}

/**
 * Greatest Eisenberg–Noe clearing vector by the fictitious-default algorithm:
 * start from full payment p = pbar and D = ∅; each round marks as defaulting
 * every node whose assets at the current p are short of its obligations
 * (strictly: e' + inflow < pbar), then solves the linear system in which
 * defaulting nodes pay all they have and the others pay in full. D only grows
 * (the new p is ≤ the old p, so a node short before is short after), so there
 * are at most n rounds that add a node (one linear solve each) plus one pass
 * that confirms: at most n + 1 passes and n linear solves, exact termination.
 * The "singular" state is unreachable for valid params (proof in
 * docs/intel/stress-benchmarks.md, Failure modes); it is kept only as a guard. A node's default round is the round
 * in which it first enters D (1 = short with everyone else paying in full).
 */
export function contagionOracle(input) {
  const pre = prepare("contagion", input);
  if (pre.problems) return invalid(pre.problems);
  const params = pre.params;
  const sys = contagionSystem(params);
  const { n, e, pbar, L } = sys;
  let p = pbar.slice(), D = new Set(), rounds = 0, solves = 0;
  const round = new Array(n).fill(null);
  for (let guard = 0; ; guard++) {
    if (guard > n) throw new Error("contagionOracle: more than n + 1 passes (n adding rounds plus one confirming pass): monotonicity violated");
    const short = new Set();
    for (let i = 0; i < n; i++) if (qCmp(qAdd(e[i], sys.inflow(p, i)), pbar[i]) < 0) short.add(i);
    for (const i of D) if (!short.has(i)) throw new Error("contagionOracle: default set shrank (monotonicity violated)");
    if (short.size === D.size) break;
    rounds++;
    for (const i of short) if (!D.has(i)) round[i] = rounds;
    D = short;
    // Defaulting nodes: p_i − Σ_{j∈D} Π_ji p_j = e'_i + Σ_{j∉D} L_ji (non-defaulting j pay pbar_j, Π_ji·pbar_j = L_ji).
    const idx = [...D].sort((a, b) => a - b);
    const A = idx.map((i) => idx.map((j) => {
      const own = i === j ? ONE : ZERO;
      return isPos(L[j][i]) ? qSub(own, qDiv(L[j][i], pbar[j])) : own;
    }));
    const rhs = idx.map((i) => {
      let s = e[i];
      for (let j = 0; j < n; j++) if (!D.has(j)) s = qAdd(s, L[j][i]);
      return s;
    });
    solves++;
    const x = solveExact(A, rhs);
    if (!x) return { version: ORACLES_VERSION, state: "singular", problems: ["the defaulting set's payment system is singular (a closed payment cycle with no surplus)"], default_set_at_failure: sortedIds(params.nodes, (i) => D.has(i)) };
    p = pbar.slice();
    idx.forEach((i, a) => { p[i] = x[a]; });
  }
  // Exact verification: p is a fixed point of Φ and lies in [0, pbar].
  const phi = clearingMap(sys, p);
  if (phi.some((v, i) => qCmp(v, p[i]) !== 0) || p.some((v, i) => v.n < 0n || qCmp(v, pbar[i]) > 0)) throw new Error("contagionOracle: result is not a clearing vector");
  const equity = p.map((v, i) => qSub(qAdd(e[i], sys.inflow(p, i)), v));
  const ids = params.nodes;
  return {
    version: ORACLES_VERSION, state: "computed", basis: BASIS,
    clearing: byId(ids, (i) => fmtQ(p[i])),
    default_set: sortedIds(ids, (i) => qCmp(p[i], pbar[i]) < 0),
    default_rounds: Object.fromEntries(ids.map((id, i) => [id, round[i]]).filter(([, r]) => r != null).sort(([a], [b]) => (a < b ? -1 : 1))),
    rounds,
    total_shortfall: fmtQ(qSum(p.map((v, i) => qSub(pbar[i], v)))),
    equity: byId(ids, (i) => fmtQ(equity[i])),
    external_recovery: fmtQ(qSum(p.map((v, i) => (isPos(pbar[i]) ? qDiv(qMul(sys.b[i], v), pbar[i]) : ZERO)))),
    uniqueness: contagionUniqueness(sys),
    linear_solves: solves,
  };
}

// ---------------------------------------------------------------- liquidity (fire sale on a step ladder)

/** Exact parsed liquidity system and its uniform clearing price function price(S). */
export function liquiditySystem(params) {
  const p0 = parseValue(params.price);
  const caps = [];
  let cum = ZERO;
  for (const l of params.ladder) { cum = qAdd(cum, parseValue(l.quantity)); caps.push({ upTo: cum, frac: parseValue(l.price_fraction) }); }
  const floor = parseValue(params.floor_fraction);
  /** p0 when nothing is sold; p0·f_k on level k = the first level whose cumulative capacity is ≥ S; p0·floor beyond the ladder. */
  const price = (S) => {
    if (!isPos(S)) return p0;
    for (const c of caps) if (qCmp(S, c.upTo) <= 0) return qMul(p0, c.frac);
    return qMul(p0, floor);
  };
  const cash = params.cash.map(parseValue), hold = params.holdings.map(parseValue), w = params.withdrawals.map(parseValue);
  const need = w.map((x, i) => qMax(ZERO, qSub(x, cash[i])));
  /** Units node i sells at price P: just enough to meet its withdrawals, capped at its holdings. */
  const units = (P) => need.map((x, i) => qMin(hold[i], qDiv(x, P)));
  const levels = [p0, ...caps.map((c) => qMul(p0, c.frac)), qMul(p0, floor)];
  return { p0, caps, floor, price, cash, hold, w, need, units, levels };
}

/**
 * Greatest uniform-price fire-sale equilibrium: P = price(Σ_i units_i(P)).
 * Iterate P_{k+1} = price(S(P_k)) from P_0 = p0. S(·) is non-increasing in P
 * and price(·) non-increasing in S, so the map is non-decreasing and the
 * sequence is non-increasing; it takes values in the finite set
 * {p0, p0·f_1, …, p0·f_L, p0·floor}, so it stops after at most L + 1 strict
 * decreases. Any fixed point P° ≤ p0 satisfies P° ≤ P_k for every k, so the
 * limit is the greatest equilibrium. `rounds` counts strict decreases.
 */
export function liquidityOracle(input) {
  const pre = prepare("liquidity", input);
  if (pre.problems) return invalid(pre.problems);
  const params = pre.params;
  const sys = liquiditySystem(params);
  let P = sys.p0, rounds = 0;
  for (;;) {
    const next = sys.price(qSum(sys.units(P)));
    const c = qCmp(next, P);
    if (c === 0) break;
    if (c > 0) throw new Error("liquidityOracle: price rose (monotonicity violated)");
    if (++rounds > sys.caps.length + 1) throw new Error("liquidityOracle: round bound L + 1 exceeded");
    P = next;
  }
  const u = sys.units(P);
  const ids = params.nodes;
  const short = sys.need.map((x, i) => qMax(ZERO, qSub(x, qMul(sys.hold[i], P))));
  return {
    version: ORACLES_VERSION, state: "computed", basis: BASIS,
    price: fmtQ(P), rounds,
    units_sold: byId(ids, (i) => fmtQ(u[i])),
    total_sold: fmtQ(qSum(u)),
    proceeds: byId(ids, (i) => fmtQ(qMul(u[i], P))),
    illiquid_set: sortedIds(ids, (i) => isPos(short[i])),
    shortfall: byId(ids, (i) => fmtQ(short[i])),
    total_shortfall: fmtQ(qSum(short)),
  };
}

/**
 * Helper, not an oracle: its arguments (canonical strings or rationals) are
 * not validated; callers pass values already checked. A sale of `quantity`
 * walked down a ladder, each level at its own price fraction of `mark`
 * (discriminatory, not uniform). Returns exact
 * { proceeds, unsold, fills }. Used to cross-check the cascade engine's
 * liquidation proceeds; a different pricing rule from liquidityOracle.
 */
export function ladderProceeds(quantity, ladder, mark) {
  const asQ = (x) => (typeof x === "string" ? parseCanonical(x) : x);
  let left = asQ(quantity);
  const m = asQ(mark);
  let proceeds = ZERO;
  const fills = [];
  for (const l of ladder) {
    if (!isPos(left)) break;
    const take = qMin(left, asQ(l.quantity));
    proceeds = qAdd(proceeds, qMul(qMul(take, asQ(l.price_fraction)), m));
    fills.push(fmtQ(take));
    left = qSub(left, take);
  }
  return { proceeds: fmtQ(proceeds), unsold: fmtQ(left), fills };
}

// ---------------------------------------------------------------- solvency (capital depletion)

export function solvencySystem(params) {
  const prices = params.prices.map(parseValue), s = params.shock.map(parseValue);
  const tau = parseValue(params.threshold);
  const A = params.holdings.map((row) => qSum(row.map((h, k) => qMul(qMul(parseValue(h), prices[k]), qSub(ONE, s[k])))));
  const V = params.holdings.map((row) => qSum(row.map((h, k) => qMul(parseValue(h), prices[k]))));
  const l = params.liabilities.map(parseValue);
  return { prices, s, tau, A, V, l };
}

/**
 * Post-shock assets A_i = Σ_k h_ik·p_k·(1 − s_k); capital C_i = A_i − l_i.
 * Breach iff C_i < τ·A_i (strict: exactly at the threshold is not a breach),
 * equivalently l_i > (1 − τ)·A_i. Insolvent iff C_i < 0. One round; no
 * contagion between nodes.
 */
export function solvencyOracle(input) {
  const pre = prepare("solvency", input);
  if (pre.problems) return invalid(pre.problems);
  const params = pre.params;
  const { tau, A, l } = solvencySystem(params);
  const ids = params.nodes;
  const C = A.map((a, i) => qSub(a, l[i]));
  const keep = qSub(ONE, tau);
  const breach = (i) => qCmp(C[i], qMul(tau, A[i])) < 0;
  return {
    version: ORACLES_VERSION, state: "computed", basis: BASIS,
    assets_after: byId(ids, (i) => fmtQ(A[i])),
    capital: byId(ids, (i) => fmtQ(C[i])),
    breach_set: sortedIds(ids, breach),
    insolvent_set: sortedIds(ids, (i) => C[i].n < 0n),
    capital_shortfall: fmtQ(qSum(l.map((x, i) => qMax(ZERO, qSub(x, qMul(keep, A[i])))))),
    insolvency_shortfall: fmtQ(qSum(l.map((x, i) => qMax(ZERO, qSub(x, A[i]))))),
  };
}

/**
 * The uniform shock s* (the same s on every asset) at which node i is exactly
 * at its threshold: l_i = (1 − τ)(1 − s*)·V_i, so s* = 1 − l_i / ((1 − τ)·V_i).
 * At s* the node is not breached; at any s > s* it is. Returns
 * { kind: "never" } (no breach for any s ≤ 1), { kind: "always" } (breached
 * at s = 0), { kind: "at", shock: "<exact>" } (l = (1 − τ)V gives shock "0":
 * exactly at the threshold with no shock, not breached), or
 * { kind: "invalid", problems } for invalid params or node index.
 */
export function solvencyCriticalShock(input, i) {
  const pre = prepare("solvency", input);
  if (pre.problems) return { kind: "invalid", problems: pre.problems };
  const params = pre.params;
  if (!Number.isInteger(i) || i < 0 || i >= params.nodes.length) return { kind: "invalid", problems: [`node index must be an integer in [0, ${params.nodes.length - 1}]`] };
  const { tau, V, l } = solvencySystem(params);
  const cap = qMul(qSub(ONE, tau), V[i]);
  if (!isPos(l[i])) return { kind: "never" };
  if (!isPos(cap) || qCmp(l[i], cap) > 0) return { kind: "always" };
  return { kind: "at", shock: fmtQ(qSub(ONE, qDiv(l[i], cap))) };
}

// ---------------------------------------------------------------- dispatch

export const ORACLES = Object.freeze({ contagion: contagionOracle, liquidity: liquidityOracle, solvency: solvencyOracle });
export function runOracle(family, params) {
  // FAMILIES.includes, not ORACLES[family]: "toString" or "__proto__" must not reach Object.prototype.
  return FAMILIES.includes(family) ? ORACLES[family](params) : invalid([`family must be one of ${FAMILIES.join(", ")}`]);
}
