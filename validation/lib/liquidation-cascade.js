// Lending liquidation cascade (#509 gap-fill, session DFS-20261218-S22).
// Research tooling, SYNTHETIC inputs only. Spec: docs/models/research/liquidation-cascade.md.
//
// Extends the #704 reference case (validation/lib/liquidation-reference.js, the
// #509 baseline of record) with the items its spec leaves open:
//   - collateral deterioration: executed liquidation sales move the mark by a
//     stated permanent linear impact;
//   - depth replenishment between steps at a stated rate;
//   - several markets drawing on ONE depth ladder per collateral asset, so the
//     depth is consumed once and never double counted;
//   - direct vs indirect attribution with an exact sum identity;
//   - ablations against the single-step baseline;
//   - a grid envelope over stated parameter bounds in the scenario engine's
//     results[] {metric, unit, value, low, high, range_basis, status} shape.
// With zero impact, zero replenishment and one market it reduces to the #704 rules.
//
// Exact rational arithmetic (BigInt). No random draws, no network, no Worker
// code, no thresholds, no defaults for assumed parameters. Outputs are scenario
// results for the stated inputs and rules: not probabilities, forecasts or
// expected losses. Missing inputs give `insufficient`, inconsistent ones
// `invalid`, and a mark the impact model drives to zero or below `out_of_domain`.

export const CASCADE_VERSION = "liquidation-cascade/0.2.0";
export const INPUT_SCHEMA = "liquidation-cascade-input/1";
export const BASIS = "scenario result for the stated synthetic inputs and rules; not a probability, forecast or expected loss";

// ── exact rationals ─────────────────────────────────────────────────────────
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
const R = (n, d = 1n) => {
  if (d === 0n) throw new Error("division by zero");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
};
const isNumLike = (x) => (typeof x === "number" && Number.isInteger(x)) || (typeof x === "string" && /^\s*-?\d+(\.\d+)?\s*$|^\s*-?\d+\s*\/\s*\d+\s*$/.test(x));
/** Parse "12", "0.8", "8/147" or an integer number into an exact rational. */
export function rat(x) {
  if (x && typeof x === "object" && "n" in x) return x;
  if (typeof x === "number") {
    if (!Number.isInteger(x)) throw new Error(`pass non-integers as strings: ${x}`);
    return R(BigInt(x));
  }
  const s = String(x).trim();
  if (s.includes("/")) { const [a, b] = s.split("/"); return R(BigInt(a.trim()), BigInt(b.trim())); }
  const m = s.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`not a decimal: ${s}`);
  const frac = m[3] || "";
  return R(BigInt(m[1] + m[2] + frac), 10n ** BigInt(frac.length));
}
const add = (a, b) => R(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a, b) => R(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a, b) => R(a.n * b.n, a.d * b.d);
const div = (a, b) => R(a.n * b.d, a.d * b.n);
const cmp = (a, b) => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };
const lo = (a, b) => (cmp(a, b) <= 0 ? a : b);
const hi = (a, b) => (cmp(a, b) >= 0 ? a : b);
const ZERO = R(0n), ONE = R(1n);
const isPos = (a) => a.n > 0n;

/** Canonical exact string: a terminating decimal when the reduced denominator is 2^a·5^b, else "n/d". */
export function fmt(x) {
  x = rat(x);
  let d = x.d, two = 0n, five = 0n;
  while (d % 2n === 0n) { d /= 2n; two++; }
  while (d % 5n === 0n) { d /= 5n; five++; }
  if (d !== 1n) return `${x.n}/${x.d}`;
  const places = two > five ? two : five;
  const scaled = (x.n * 10n ** places) / x.d;
  const neg = scaled < 0n;
  const digits = (neg ? -scaled : scaled).toString().padStart(Number(places) + 1, "0");
  const body = places ? `${digits.slice(0, -Number(places))}.${digits.slice(-Number(places))}` : digits;
  return (neg ? "-" : "") + body;
}
/** Exact equality of two canonical strings or rationals after reduction. */
export const sameRational = (a, b) => cmp(rat(a), rat(b)) === 0;

const PARAMS = ["liquidation_threshold", "close_factor", "liquidation_bonus", "gas_cost", "reserve"];
const byStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ── validation ──────────────────────────────────────────────────────────────

/** Returns { state: null | "insufficient" | "invalid", missing, problems }. */
export function checkInput(input) {
  const missing = [], problems = [];
  const assets = input && typeof input.assets === "object" && input.assets && !Array.isArray(input.assets) ? input.assets : null;
  const markets = Array.isArray(input?.markets) ? input.markets : null;
  if (!assets || !Object.keys(assets).length) missing.push("assets");
  if (!markets || !markets.length) missing.push("markets");
  for (const k of Object.keys(assets || {}).sort(byStr)) {
    const a = assets[k] || {};
    const path = a.price_path;
    if (!Array.isArray(path) || path.length < 2 || path.some((p) => !isNumLike(p))) missing.push(`assets.${k}.price_path`);
    else if (path.some((p) => !isPos(rat(p)))) problems.push(`assets.${k}.price_path: every price must be > 0`);
    if (a.depth !== "infinite") {
      if (!Array.isArray(a.depth) || !a.depth.length || a.depth.some((l) => !l || !isNumLike(l.quantity) || !isNumLike(l.price_fraction))) missing.push(`assets.${k}.depth`);
      else {
        const fr = a.depth.map((l) => rat(l.price_fraction));
        if (a.depth.some((l) => !isPos(rat(l.quantity)))) problems.push(`assets.${k}.depth: every quantity must be > 0`);
        if (fr.some((f) => !isPos(f) || cmp(f, ONE) > 0)) problems.push(`assets.${k}.depth: price_fraction must be in (0, 1]`);
        if (fr.some((f, i) => i > 0 && cmp(fr[i - 1], f) < 0)) problems.push(`assets.${k}.depth: levels must be best first (price_fraction non-increasing)`);
      }
    }
    if (!isNumLike(a.impact_per_unit)) missing.push(`assets.${k}.impact_per_unit`);
    else if (rat(a.impact_per_unit).n < 0n) problems.push(`assets.${k}.impact_per_unit must be >= 0`);
    if (!isNumLike(a.replenish_rate)) missing.push(`assets.${k}.replenish_rate`);
    else { const r = rat(a.replenish_rate); if (r.n < 0n || cmp(r, ONE) > 0) problems.push(`assets.${k}.replenish_rate must be in [0, 1]`); }
  }
  const ids = new Set(), used = new Set();
  for (const m of markets || []) {
    const id = m?.id;
    if (ids.has(id)) problems.push(`markets: duplicate id ${id}`);
    ids.add(id);
    if (!assets || !(m.collateral_asset in assets)) problems.push(`markets.${id}.collateral_asset: not in assets`);
    else used.add(m.collateral_asset);
    const p = m.params || {};
    for (const k of PARAMS) if (!isNumLike(p[k])) missing.push(`markets.${id}.params.${k}`);
    if (PARAMS.every((k) => isNumLike(p[k]))) {
      for (const k of ["liquidation_threshold", "close_factor"]) {
        const v = rat(p[k]);
        if (!isPos(v) || cmp(v, ONE) > 0) problems.push(`markets.${id}.params.${k} must be in (0, 1]`);
      }
      for (const k of ["liquidation_bonus", "gas_cost", "reserve"]) if (rat(p[k]).n < 0n) problems.push(`markets.${id}.params.${k} must be >= 0`);
    }
    if (!Number.isInteger(m.oracle_delay_steps) || m.oracle_delay_steps < 0) missing.push(`markets.${id}.oracle_delay_steps`);
    const pos = m.positions;
    if (!Array.isArray(pos) || !pos.length || pos.some((x) => !isNumLike(x?.collateral) || !isNumLike(x?.debt))) missing.push(`markets.${id}.positions`);
    else {
      if (new Set(pos.map((x) => x.id)).size !== pos.length) problems.push(`markets.${id}.positions: duplicate id`);
      if (pos.some((x) => rat(x.collateral).n < 0n || rat(x.debt).n < 0n)) problems.push(`markets.${id}.positions: collateral and debt must be >= 0`);
    }
  }
  const lengths = new Set([...used].filter((k) => Array.isArray(assets[k].price_path)).map((k) => assets[k].price_path.length));
  if (lengths.size > 1) problems.push("assets: price paths of the assets in use differ in length");
  if (missing.length) return { state: "insufficient", missing: [...new Set(missing)].sort(byStr), problems };
  if (problems.length) return { state: "invalid", missing, problems };
  return { state: null, missing, problems };
}

// ── one cascade run ─────────────────────────────────────────────────────────

/**
 * Run the cascade. Input (schema liquidation-cascade-input/1):
 *   assets:  { [asset]: { price_path: [p0, …, pT], depth: [{ quantity, price_fraction }] | "infinite",
 *                         impact_per_unit, replenish_rate } }
 *   markets: [{ id, collateral_asset, oracle_delay_steps,
 *               params: { liquidation_threshold, close_factor, liquidation_bonus, gas_cost, reserve },
 *               positions: [{ id, collateral, debt }] }]
 *   options: { profitability_rule = true }
 * Rules per step t = 1..T (docs/models/research/liquidation-cascade.md, "Rules"):
 *   1. replenish each level (t ≥ 2): left += ρ·(capacity − left);
 *   2. mark m_t = p_t·(1 − λ·S_{t−1}), S = units of the asset sold by executed liquidations so far, m_0 = p_0;
 *   3. oracle o_t = m_{max(0, t − delay)} per market;
 *   4. one queue over every market: eligible when collateral·o·LT < debt, ordered by HF, market id, position id;
 *   5. repay r = cf·debt, seize s = r(1 + bonus)/o capped at collateral; sell s into the asset's shared ladder at
 *      fraction·m_t; refuse when the ladder cannot absorb s (depth_exhausted) or proceeds − gas < r (unprofitable).
 * End: valuation v = p_T·(1 − λ·S_T); per market shortfall = Σ max(0, debt − collateral·v),
 *      reserve drawdown = min(reserve, shortfall), bad debt = the rest. Reserves are not pooled across markets.
 */
export function runCascade(input) {
  const chk = checkInput(input);
  if (chk.state === "insufficient") return { version: CASCADE_VERSION, state: "insufficient", missing: chk.missing };
  if (chk.state === "invalid") return { version: CASCADE_VERSION, state: "invalid", problems: chk.problems };
  const profitRule = input.options?.profitability_rule !== false;

  const usedAssets = [...new Set(input.markets.map((m) => m.collateral_asset))].sort(byStr);
  const A = new Map();
  for (const k of usedAssets) {
    const a = input.assets[k];
    const infinite = a.depth === "infinite";
    A.set(k, {
      path: a.price_path.map(rat), infinite,
      levels: infinite ? [] : a.depth.map((l) => ({ capacity: rat(l.quantity), left: rat(l.quantity), frac: rat(l.price_fraction), sold: ZERO, replenished: ZERO })),
      lambda: rat(a.impact_per_unit), rho: rat(a.replenish_rate), soldTotal: ZERO, marks: [rat(a.price_path[0])],
    });
  }
  const T = A.get(usedAssets[0]).path.length - 1;

  const markets = [...input.markets].sort((a, b) => byStr(a.id, b.id)).map((m) => ({
    id: m.id, asset: m.collateral_asset, delay: m.oracle_delay_steps,
    P: Object.fromEntries(PARAMS.map((k) => [k, rat(m.params[k])])),
    pos: [...m.positions].sort((a, b) => byStr(a.id, b.id)).map((x) => ({
      id: x.id, coll: rat(x.collateral), debt: rat(x.debt), firstMarket: null, firstOracle: null, liquidatedAt: [], refusedAt: [],
    })),
  }));

  const liquidations = [], refusals = [];
  const outOfDomain = (k, what) => ({ version: CASCADE_VERSION, state: "out_of_domain",
    problems: [`assets.${k}: ${what} is not positive (impact_per_unit x units sold >= 1)`] });

  for (let t = 1; t <= T; t++) {
    for (const [k, a] of A) {
      if (t >= 2) for (const l of a.levels) {
        const back = mul(a.rho, sub(l.capacity, l.left));
        l.left = add(l.left, back); l.replenished = add(l.replenished, back);
      }
      const mark = mul(a.path[t], sub(ONE, mul(a.lambda, a.soldTotal)));
      if (!isPos(mark)) return outOfDomain(k, `mark price at step ${t}`);
      a.marks.push(mark);
    }
    const queue = [];
    for (const m of markets) {
      const a = A.get(m.asset);
      const o = a.marks[Math.max(0, t - m.delay)];
      const LT = m.P.liquidation_threshold;
      for (const x of m.pos) {
        if (!isPos(x.debt)) continue;
        if (x.firstMarket == null && cmp(mul(mul(x.coll, a.marks[t]), LT), x.debt) < 0) x.firstMarket = t;
        if (cmp(mul(mul(x.coll, o), LT), x.debt) < 0) queue.push({ m, x, o, hf: div(mul(mul(x.coll, o), LT), x.debt) });
      }
    }
    queue.sort((p, q) => cmp(p.hf, q.hf) || byStr(p.m.id, q.m.id) || byStr(p.x.id, q.x.id));
    for (const { m, x, o } of queue) {
      const a = A.get(m.asset), mark = a.marks[t];
      if (x.firstOracle == null) x.firstOracle = t;
      const onePlusBonus = add(ONE, m.P.liquidation_bonus);
      let r = mul(m.P.close_factor, x.debt);
      let s = div(mul(r, onePlusBonus), o);
      if (cmp(s, x.coll) > 0) { s = x.coll; r = div(mul(s, o), onePlusBonus); }
      const rec = { step: t, market: m.id, position: x.id, repay: fmt(r), seize: fmt(s) };
      let unsold = ZERO, proceeds = ZERO;
      const fills = [];
      if (a.infinite) proceeds = mul(s, mark);
      else {
        unsold = s;
        for (let i = 0; i < a.levels.length && isPos(unsold); i++) {
          const take = lo(unsold, a.levels[i].left);
          if (isPos(take)) {
            fills.push([i, take]);
            proceeds = add(proceeds, mul(mul(take, a.levels[i].frac), mark));
            unsold = sub(unsold, take);
          }
        }
      }
      if (isPos(unsold)) { refusals.push({ ...rec, reason: "depth_exhausted", unsold: fmt(unsold) }); x.refusedAt.push(t); continue; }
      if (profitRule && cmp(sub(proceeds, m.P.gas_cost), r) < 0) { refusals.push({ ...rec, reason: "unprofitable", proceeds: fmt(proceeds) }); x.refusedAt.push(t); continue; }
      for (const [i, take] of fills) { a.levels[i].left = sub(a.levels[i].left, take); a.levels[i].sold = add(a.levels[i].sold, take); }
      a.soldTotal = add(a.soldTotal, s);
      x.debt = sub(x.debt, r); x.coll = sub(x.coll, s); x.liquidatedAt.push(t);
      liquidations.push({ ...rec, proceeds: fmt(proceeds) });
    }
  }

  const assetsOut = {};
  for (const [k, a] of A) {
    a.valuation = mul(a.path[T], sub(ONE, mul(a.lambda, a.soldTotal)));
    if (!isPos(a.valuation)) return outOfDomain(k, "terminal valuation price");
    assetsOut[k] = {
      units_sold: fmt(a.soldTotal), marks: a.marks.map(fmt), terminal_valuation_price: fmt(a.valuation),
      depth_remaining: a.infinite ? "infinite" : a.levels.map((l) => fmt(l.left)),
      ...(a.infinite ? {} : { depth_accounting: a.levels.map((l, i) => ({ level: i, capacity: fmt(l.capacity), replenished: fmt(l.replenished), sold: fmt(l.sold), remaining: fmt(l.left) })) }),
    };
  }

  const marketsOut = {};
  let tShort = ZERO, tDraw = ZERO, tBad = ZERO;
  for (const m of markets) {
    const v = A.get(m.asset).valuation;
    let shortfall = ZERO;
    for (const x of m.pos) shortfall = add(shortfall, hi(ZERO, sub(x.debt, mul(x.coll, v))));
    const drawdown = lo(m.P.reserve, shortfall), bad = sub(shortfall, drawdown);
    const ever = m.pos.filter((x) => x.firstOracle != null);
    marketsOut[m.id] = {
      shortfall: fmt(shortfall), reserve_drawdown: fmt(drawdown), bad_debt: fmt(bad),
      liquidations: liquidations.filter((e) => e.market === m.id).length,
      refused_attempts: refusals.filter((e) => e.market === m.id).length,
      positions_eligible: ever.length,
      positions_not_profitably_liquidatable: ever.filter((x) => x.refusedAt.length).length,
      liquidation_delay_steps: m.pos.filter((x) => x.liquidatedAt.length && x.firstMarket != null).map((x) => ({ position: x.id, steps: x.liquidatedAt[0] - x.firstMarket })),
      positions_after: m.pos.map((x) => ({ id: x.id, collateral: fmt(x.coll), debt: fmt(x.debt) })),
    };
    tShort = add(tShort, shortfall); tDraw = add(tDraw, drawdown); tBad = add(tBad, bad);
  }

  // The existing single-step calculation: breaches at the first shocked exogenous price, no depth, no impact.
  let breaching = 0;
  for (const m of input.markets) {
    const p1 = rat(input.assets[m.collateral_asset].price_path[1]), LT = rat(m.params.liquidation_threshold);
    for (const x of m.positions) if (cmp(mul(mul(rat(x.collateral), p1), LT), rat(x.debt)) < 0) breaching++;
  }

  return {
    version: CASCADE_VERSION, state: "computed", basis: BASIS, steps: T,
    totals: { shortfall: fmt(tShort), reserve_drawdown: fmt(tDraw), bad_debt: fmt(tBad), liquidations: liquidations.length, refused_attempts: refusals.length },
    markets: marketsOut, assets: assetsOut,
    baseline_single_step: { positions_breaching: breaching },
    liquidations, refusals,
  };
}

// ── attribution: direct (standalone) vs indirect (through shared depth and marks) ─

export const MONEY_FIELDS = Object.freeze(["shortfall", "reserve_drawdown", "bad_debt"]);
const onlyMarket = (input, id) => ({ ...input, markets: input.markets.filter((m) => m.id === id) });

/**
 * direct_m = market m run alone on fresh ladders and the same exogenous path; indirect_m = joint_m − direct_m.
 * Σ (direct + indirect) = joint total exactly. `isolation_error` = Σ standalone − joint total: what running each
 * market on its own would misstate by counting the shared depth once per market and ignoring the others' sales.
 */
export function attribute(input) {
  const joint = runCascade(input);
  if (joint.state !== "computed") return { version: CASCADE_VERSION, state: joint.state, abstained: ["joint"] };
  const rows = {}, abstained = [];
  for (const id of Object.keys(joint.markets).sort(byStr)) {
    const solo = runCascade(onlyMarket(input, id));
    if (solo.state !== "computed") { abstained.push(id); continue; }
    rows[id] = Object.fromEntries(MONEY_FIELDS.map((f) => {
      const j = rat(joint.markets[id][f]), d = rat(solo.markets[id][f]);
      return [f, { direct: fmt(d), indirect: fmt(sub(j, d)), joint: fmt(j) }];
    }));
  }
  if (abstained.length) return { version: CASCADE_VERSION, state: "abstained", abstained };
  const totals = Object.fromEntries(MONEY_FIELDS.map((f) => {
    let direct = ZERO, indirect = ZERO;
    for (const id of Object.keys(rows)) { direct = add(direct, rat(rows[id][f].direct)); indirect = add(indirect, rat(rows[id][f].indirect)); }
    const jt = rat(joint.totals[f]);
    return [f, { direct: fmt(direct), indirect: fmt(indirect), joint: fmt(jt), isolated_sum: fmt(direct),
      isolation_error: fmt(sub(direct, jt)), identity_holds: cmp(add(direct, indirect), jt) === 0 }];
  }));
  return { version: CASCADE_VERSION, state: "computed", basis: BASIS, markets: rows, totals };
}

// ── ablations against the baselines ────────────────────────────────────────

export const ABLATIONS = Object.freeze(["no_impact", "no_replenishment", "infinite_depth", "no_profitability_rule", "no_oracle_delay", "isolated_markets"]);
const COUNT_FIELDS = ["liquidations", "refused_attempts"];
const clone = (x) => JSON.parse(JSON.stringify(x));
const mapAssets = (input, fn) => { const c = clone(input); for (const k of Object.keys(c.assets)) fn(c.assets[k]); return c; };

function variantInput(input, name) {
  switch (name) {
    case "no_impact": return mapAssets(input, (a) => { a.impact_per_unit = "0"; });
    case "no_replenishment": return mapAssets(input, (a) => { a.replenish_rate = "0"; });
    case "infinite_depth": return mapAssets(input, (a) => { a.depth = "infinite"; });
    case "no_profitability_rule": { const c = clone(input); c.options = { ...(c.options || {}), profitability_rule: false }; return c; }
    case "no_oracle_delay": { const c = clone(input); for (const m of c.markets) m.oracle_delay_steps = 0; return c; }
    default: throw new Error(`unknown ablation ${name}`);
  }
}
const pickTotals = (t) => Object.fromEntries([...MONEY_FIELDS, ...COUNT_FIELDS].map((f) => [f, t[f]]));

/** Each ablation switches off one mechanism; `isolated_markets` sums standalone runs (shared depth counted per market). */
export function ablate(input) {
  const full = runCascade(input);
  if (full.state !== "computed") return { version: CASCADE_VERSION, state: full.state };
  const variants = ABLATIONS.map((name) => {
    let totals;
    if (name === "isolated_markets") {
      const solos = input.markets.map((m) => runCascade(onlyMarket(input, m.id)));
      if (solos.some((s) => s.state !== "computed")) return { variant: name, state: "abstained" };
      totals = Object.fromEntries(MONEY_FIELDS.map((f) => [f, fmt(solos.reduce((acc, s) => add(acc, rat(s.totals[f])), ZERO))]));
      for (const f of COUNT_FIELDS) totals[f] = solos.reduce((acc, s) => acc + s.totals[f], 0);
    } else {
      const r = runCascade(variantInput(input, name));
      if (r.state !== "computed") return { variant: name, state: r.state };
      totals = pickTotals(r.totals);
    }
    const delta = Object.fromEntries(MONEY_FIELDS.map((f) => [f, fmt(sub(rat(totals[f]), rat(full.totals[f])))]));
    for (const f of COUNT_FIELDS) delta[f] = totals[f] - full.totals[f];
    return { variant: name, state: "computed", totals, delta_vs_full: delta };
  });
  return { version: CASCADE_VERSION, state: "computed", basis: BASIS, full: pickTotals(full.totals), baseline_single_step: full.baseline_single_step, variants };
}

// ── grid envelope in the scenario engine's results[] shape ─────────────────

export const MAX_BOUNDS = 5;
export const RESULT_METRICS = Object.freeze([
  ["total_shortfall", "shortfall", "debt-asset units"],
  ["total_reserve_drawdown", "reserve_drawdown", "debt-asset units"],
  ["total_bad_debt", "bad_debt", "debt-asset units"],
  ["liquidations", "liquidations", "count"],
  ["refused_attempts", "refused_attempts", "count"],
]);
export const rangeBasis = (n) => `grid envelope over {low, stated, high} of ${n} stated parameter bound(s), ${3 ** n} runs at most; ` +
  "min and max of the evaluated points only; not a confidence interval and not a bound between grid points";

const segs = (path) => path.split(".");
function getAt(obj, path) {
  let cur = obj;
  for (const p of segs(path)) cur = Array.isArray(cur) ? cur.find((x) => x?.id === p) : cur?.[p];
  return cur;
}
function setAt(obj, path, value) {
  const ps = segs(path);
  let cur = obj;
  for (const p of ps.slice(0, -1)) cur = Array.isArray(cur) ? cur.find((x) => x?.id === p) : cur[p];
  cur[ps[ps.length - 1]] = value;
}

/**
 * bounds: [{ path, low, high }], path such as "assets.X.impact_per_unit", "markets.M1.params.gas_cost" or
 * "markets.M1.oracle_delay_steps". Every combination of {low, stated, high} is run (3^n, n ≤ 5). If any grid run
 * abstains, low and high are null with status range_not_available: no partial range is shown.
 */
export function envelope(input, bounds = []) {
  if (bounds.length > MAX_BOUNDS) return { version: CASCADE_VERSION, state: "invalid", problems: [`at most ${MAX_BOUNDS} bounds`] };
  const point = runCascade(input);
  if (point.state !== "computed") return { version: CASCADE_VERSION, state: point.state };
  const axes = [];
  for (const b of bounds) {
    const stated = getAt(input, b.path);
    if (stated === undefined) return { version: CASCADE_VERSION, state: "invalid", problems: [`bounds.${b.path}: no such input`] };
    if (Number.isInteger(stated)) {
      if (!(b.low <= stated && stated <= b.high)) return { version: CASCADE_VERSION, state: "invalid", problems: [`bounds.${b.path}: stated value is outside [low, high]`] };
      axes.push([b.path, [...new Set([b.low, stated, b.high])].sort((x, y) => x - y)]);
    } else {
      const [l, s, h] = [rat(b.low), rat(stated), rat(b.high)];
      if (cmp(l, s) > 0 || cmp(s, h) > 0) return { version: CASCADE_VERSION, state: "invalid", problems: [`bounds.${b.path}: stated value is outside [low, high]`] };
      const vals = [l, s, h].sort(cmp).filter((v, i, arr) => i === 0 || cmp(arr[i - 1], v) !== 0);
      axes.push([b.path, vals.map(fmt)]);
    }
  }
  let combos = [[]];
  for (const [, vals] of axes) combos = combos.flatMap((c) => vals.map((v) => [...c, v]));
  const runs = [];
  let abstained = 0;
  for (const combo of bounds.length ? combos : []) {
    const c = clone(input);
    axes.forEach(([path], i) => setAt(c, path, combo[i]));
    const r = runCascade(c);
    if (r.state === "computed") runs.push(r); else abstained++;
  }
  const n = bounds.length;
  const results = RESULT_METRICS.map(([metric, field, unit]) => {
    const value = fmt(point.totals[field]);
    if (!n) return { metric, unit, value, low: value, high: value, range_basis: "exact: does not depend on a ranged parameter", status: "computed" };
    if (abstained) return { metric, unit, value, low: null, high: null, range_basis: null, status: "range_not_available", reason: `${abstained} of ${combos.length} grid runs abstained` };
    const vs = runs.map((r) => rat(r.totals[field]));
    return { metric, unit, value, low: fmt(vs.reduce(lo)), high: fmt(vs.reduce(hi)), range_basis: rangeBasis(n), status: "computed" };
  });
  return { version: CASCADE_VERSION, state: "computed", basis: BASIS, grid_runs: runs.length + abstained, results };
}

// ── fixtures (all synthetic; hand-computed in the spec) ────────────────────

const REF_PARAMS = Object.freeze({ liquidation_threshold: "0.8", close_factor: "0.5", liquidation_bonus: "0.05", gas_cost: "1", reserve: "50" });
const REF_LADDER = Object.freeze([{ quantity: "5", price_fraction: "0.98" }, { quantity: "3", price_fraction: "0.97" }]);
const REF_POSITIONS = Object.freeze([{ id: "A", collateral: "10", debt: "600" }, { id: "B", collateral: "10", debt: "750" }, { id: "C", collateral: "4", debt: "300" }]);

/** Map a #704 reference-market input to a one-market cascade input with zero impact and zero replenishment. */
export function fromReferenceMarket(ref, id = "M") {
  return {
    schema: INPUT_SCHEMA,
    assets: { X: { price_path: ref.price_path, depth: ref.depth, impact_per_unit: "0", replenish_rate: "0" } },
    markets: [{ id, collateral_asset: "X", oracle_delay_steps: ref.oracle_delay_steps, params: ref.params, positions: ref.positions }],
  };
}

/** #704's reference market (docs/models/lending-liquidation.md), restated in the cascade schema. */
export function referenceInput({ price_path = ["100", "90", "90"], oracle_delay_steps = 0, params = {}, depth = REF_LADDER } = {}) {
  return fromReferenceMarket({ price_path: [...price_path], oracle_delay_steps, params: { ...REF_PARAMS, ...params },
    depth: depth && clone(depth), positions: clone(REF_POSITIONS) });
}

const oneP = (id, over = {}) => ({ id, collateral_asset: "X", oracle_delay_steps: 0, params: { ...REF_PARAMS }, positions: [{ id: "P", collateral: "10", debt: "700" }], ...over });

export const CASCADE_FIXTURES = Object.freeze({
  /** Two markets share one ladder: running them apart counts the depth twice. */
  C1_shared_depth: () => ({ schema: INPUT_SCHEMA,
    assets: { X: { price_path: ["100", "70", "70"], depth: clone(REF_LADDER), impact_per_unit: "0", replenish_rate: "0" } },
    markets: ["M1", "M2"].map((id) => ({ id, collateral_asset: "X", oracle_delay_steps: 0, params: { ...REF_PARAMS }, positions: [{ id: "B", collateral: "10", debt: "750" }] })) }),
  /** One market; the liquidations' own sales move the mark (collateral deterioration). */
  C2_impact: () => ({ schema: INPUT_SCHEMA,
    assets: { X: { price_path: ["100", "80", "80"], depth: [{ quantity: "10", price_fraction: "0.98" }], impact_per_unit: "8/147", replenish_rate: "0" } },
    markets: [oneP("M")] }),
  /** #704's R2 with half the consumed depth returning each step: a further liquidation of an insolvent position. */
  C3_replenishment: () => { const c = referenceInput({ price_path: ["100", "60", "60"] }); c.assets.X.replenish_rate = "1/2"; return c; },
  /** C2's market twice on one ladder and one mark. */
  C4_shared_impact: () => ({ schema: INPUT_SCHEMA,
    assets: { X: { price_path: ["100", "80", "80"], depth: [{ quantity: "10", price_fraction: "0.98" }], impact_per_unit: "8/147", replenish_rate: "0" } },
    markets: [oneP("M1"), oneP("M2")] }),
  /** The impact model leaves its domain: the next mark would be below zero. */
  C5_out_of_domain: () => { const c = CASCADE_FIXTURES.C2_impact(); c.assets.X.impact_per_unit = "0.25"; return c; },
});
