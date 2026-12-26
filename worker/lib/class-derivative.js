/**
 * Look-through for derivative, liquid-staking, LP and bridged positions (#191), first slice.
 *
 * Pure: no I/O. Inputs are plain rows: registry relationship edges shaped like
 * `registry_relationships` from the #110 schema, the published ratings of the
 * underlying subjects from ONE snapshot, observed pool state for LP positions,
 * and dated factor observations. Nothing is fetched here.
 *
 * Rules held here (fixture-proven in test/class-derivative.mjs):
 *  - A position resolves to its underlying subject(s) only through edges with an
 *    exact ratio, a source and an observation time. A ticker string is never an
 *    underlying; a missing ratio is never 1.
 *  - Traversal is bounded: a published maximum depth and a maximum number of
 *    edge visits. A cycle gives `unresolved_loop`, an over-depth chain or an
 *    exhausted step budget gives `unresolved_depth`; both list the edges.
 *  - Arithmetic on units is exact (rationals over BigInt), so portfolio and
 *    cohort exposure equals the hand-computed figure, not one within a tolerance.
 *  - One observed unit is attributed once: the same observation (by key) read
 *    twice, as a raw balance and as a classified position, counts once; a
 *    bridged or wrapped supply is a claim on its immediate underlying, never
 *    added to the canonical supply and never counted again one layer down.
 *  - The position is never rated better than its weakest underlying dependency:
 *    the `underlying` dimension is the worst severity and worst state across
 *    every underlying reached with non-zero weight. A withheld underlying
 *    withholds the position (abstention is inherited).
 *  - Wrapper factors (counterparty, leverage, slashing, depeg, bridge) apply per
 *    the applicability matrix; an inapplicable factor is `not_applicable`.
 *  - Any unset threshold abstains with `class_model_not_ready`.
 *  - Point in time and redelivery (#621): an edge whose rate was observed after
 *    the evaluation time, a factor fact, discount point or bridge incident dated
 *    after it are read as absent. An identical edge, supply row or discount point
 *    delivered twice counts once; two different records under one edge id are a
 *    disputed edge, and two different supply rows for one subject are unresolved.
 *
 * Edge direction (open question to #110, documented in the card): for `wraps`,
 * `bridged_from` and `receipt_of`, from_id is the derivative and to_id the
 * underlying, ratio = underlying units per derivative unit; `underlying_of` is
 * the reverse edge. LP positions use observed pool state, not an edge.
 */
import { positionAmounts, fromRaw } from './univ3-math.js';

import { incompleteRecords, listOf, hasDate, nonNegative } from './class-records.js';

export const POSITION_TYPES = Object.freeze(['receipt', 'lst', 'lp', 'bridged']);
export const FACTORS = Object.freeze(['counterparty', 'leverage', 'slashing', 'depeg', 'bridge']);
export const DIMENSIONS = Object.freeze(['underlying', ...FACTORS]);

/** Applicability matrix: position type × factor. `true` = required, `false` = not applicable. */
export const APPLICABILITY = Object.freeze({
  receipt: Object.freeze({ counterparty: true, leverage: true, slashing: false, depeg: true, bridge: false }),
  lst:     Object.freeze({ counterparty: true, leverage: false, slashing: true, depeg: true, bridge: false }),
  lp:      Object.freeze({ counterparty: true, leverage: false, slashing: false, depeg: false, bridge: false }),
  bridged: Object.freeze({ counterparty: true, leverage: false, slashing: false, depeg: true, bridge: true }),
});

/** Edge kinds traversed for look-through, with direction. Other kinds are ignored here. */
export const LOOKTHROUGH_KINDS = Object.freeze({ wraps: 'forward', bridged_from: 'forward', receipt_of: 'forward', underlying_of: 'reverse' });

const EXCLUDED_INSTRUMENTS = { perpetual: 'instrument_outside_model', option: 'instrument_outside_model', offchain_derivative: 'instrument_outside_model' };
const DAY = 86400000;
const ms = (t) => (typeof t === 'number' ? t : Date.parse(t));
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));
const dated = (f) => f && f.source && f.as_of && !Number.isNaN(ms(f.as_of));
// Key-order-free spelling of a record, so an identical redelivery is recognised (#621).
const stable = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`) : JSON.stringify(v ?? null));

// ── exact rationals ──────────────────────────────────────────────────────────

const babs = (a) => (a < 0n ? -a : a);
const gcd = (a, b) => { a = babs(a); b = babs(b); while (b) [a, b] = [b, a % b]; return a || 1n; };
function rat(n, d = 1n) { if (d === 0n) throw new Error('zero denominator'); if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d); return { n: n / g, d: d / g }; }
/** Parse an exact decimal string ("1.05", "20") into a rational. Returns null on anything else. */
export function parseDecimal(s) {
  if (typeof s !== 'string' || !/^\d+(\.\d+)?$/.test(s)) return null;
  const [i, f = ''] = s.split('.');
  return rat(BigInt(i + f), 10n ** BigInt(f.length));
}
const mul = (a, b) => rat(a.n * b.n, a.d * b.d);
const add = (a, b) => rat(a.n * b.d + b.n * a.d, a.d * b.d);
const inv = (a) => rat(a.d, a.n);
const ZERO = rat(0n);
const ONE = rat(1n);
/** Exact string: a terminating decimal when it is one, otherwise "n/d". */
export function ratString(r) {
  let d = r.d, twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d !== 1n) return `${r.n}/${r.d}`;
  const k = Math.max(twos, fives);
  const scaled = r.n * (10n ** BigInt(k)) / r.d;
  if (!k) return scaled.toString();
  const neg = scaled < 0n, s = babs(scaled).toString().padStart(k + 1, '0');
  return (neg ? '-' : '') + (s.slice(0, -k) + '.' + s.slice(-k)).replace(/\.?0+$/, '');
}

// ── edges ────────────────────────────────────────────────────────────────────

const edgeRef = (e) => e.id ?? `${e.kind}:${e.from_id}->${e.to_id}`;
const validAt = (e, t) => ms(e.valid_from) <= t && (e.valid_to == null || t < ms(e.valid_to));

/** Look-through edges out of each node at `as_of`, normalised to derivative → underlying. */
export function lookthroughIndex(edges, as_of) {
  const t = ms(as_of);
  const out = new Map();
  // Redelivery (#621): identical copies of one edge collapse; different records under one edge id are disputed.
  const versions = new Map();
  for (const e of edges || []) {
    if (!e) continue;
    const ref = edgeRef(e);
    if (!versions.has(ref)) versions.set(ref, new Map());
    versions.get(ref).set(stable(e), e);
  }
  const unique = [...versions.values()].flatMap((v) => [...v.values()].map((e) => (v.size > 1 ? { ...e, state: 'disputed' } : e)));
  for (const e of unique) {
    const dir = LOOKTHROUGH_KINDS[e.kind];
    if (!dir || !validAt(e, t) || e.state === 'closed') continue;
    // Point in time (#621): a rate first observed after the evaluation time is not known yet.
    if (e.observed_at != null && ms(e.observed_at) > t) continue;
    const from = dir === 'forward' ? e.from_id : e.to_id;
    const to = dir === 'forward' ? e.to_id : e.from_id;
    const r = parseDecimal(e.ratio);
    const ratio = r && r.n !== 0n ? (dir === 'forward' ? r : inv(r)) : null;
    if (!out.has(from)) out.set(from, []);
    out.get(from).push({ ref: edgeRef(e), kind: e.kind, from, to, ratio, disputed: e.state === 'disputed', source_ref: e.source_ref || null, observed_at: e.observed_at ?? null });
  }
  for (const list of out.values()) list.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  return out;
}

/**
 * Resolve one subject to its underlying subjects and exact units of each per unit held.
 * Returns { state: 'resolved', weights: [{ subject_id, units_per_unit, paths }], depth, steps, edges_used }
 *      or { state: 'unresolved_loop' | 'unresolved_depth' | 'edge_unusable', edges, steps, ... }.
 * A node with no look-through edge is an underlying (terminal).
 */
export function resolve(subject_id, index, { max_depth, max_steps }) {
  let steps = 0;
  const weights = new Map();
  const used = new Map();
  let fail = null;
  let deepest = 0;
  function walk(node, factor, stack, path) {
    if (fail) return;
    const out = index.get(node);
    if (!out || !out.length) {
      if (node === subject_id) return; // not a derivative at all
      const w = weights.get(node) || { units: ZERO, paths: [] };
      w.units = add(w.units, factor); w.paths.push(path.map((e) => e.ref));
      weights.set(node, w);
      deepest = Math.max(deepest, path.length);
      return;
    }
    for (const e of out) {
      if (fail) return;
      steps += 1;
      if (steps > max_steps) { fail = { state: 'unresolved_depth', reason: 'step_bound_exceeded', edges: [...path, e].map((x) => x.ref) }; return; }
      const at = stack.indexOf(e.to);
      if (at !== -1) { fail = { state: 'unresolved_loop', reason: 'cycle', edges: [...path.slice(at), e].map((x) => x.ref) }; return; }
      if (path.length + 1 > max_depth) { fail = { state: 'unresolved_depth', reason: 'max_depth_exceeded', edges: [...path, e].map((x) => x.ref) }; return; }
      if (e.disputed) { fail = { state: 'edge_unusable', reason: 'edge_disputed', reason_code: 'sources_in_conflict', edges: [e.ref] }; return; }
      if (!e.ratio) { fail = { state: 'edge_unusable', reason: 'exchange_rate_missing', reason_code: 'required_dimension_insufficient', edges: [e.ref] }; return; }
      if (!e.source_ref || e.observed_at == null) { fail = { state: 'edge_unusable', reason: 'exchange_rate_unsourced', reason_code: 'required_dimension_insufficient', edges: [e.ref] }; return; }
      used.set(e.ref, e);
      walk(e.to, mul(factor, e.ratio), [...stack, e.to], [...path, e]);
    }
  }
  walk(subject_id, ONE, [subject_id], []);
  if (fail) return { ...fail, steps };
  return {
    state: 'resolved', steps, depth: deepest,
    weights: [...weights.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, w]) => ({ subject_id: id, units_per_unit: ratString(w.units), units: w.units, paths: w.paths })),
    edges_used: [...used.values()],
  };
}

// ── LP legs from observed pool state (existing univ3-math, not a copy) ───────

/** Two legs of a concentrated-liquidity position, in token units. Null when unusable. */
export function lpLegs(pos) {
  const a = positionAmounts(pos);
  if (!a) return null;
  const a0 = fromRaw(a.amount0, pos.decimals0), a1 = fromRaw(a.amount1, pos.decimals1);
  if (a0 == null || a1 == null || !pos.token0_subject || !pos.token1_subject) return null;
  return [{ subject_id: pos.token0_subject, amount: a0 }, { subject_id: pos.token1_subject, amount: a1 }];
}

// ── attribution: each observed unit once ─────────────────────────────────────

/**
 * Exact underlying exposure of a set of holdings.
 * holdings: [{ observation_key, subject_id, amount: "decimal" }] or LP
 *           [{ observation_key, type: 'lp', legs: [{ subject_id, amount: "decimal" }] }].
 * The same observation_key read twice (e.g. raw balance and classified position) counts once.
 * Returns { state, exposure: { subject_id: "decimal" }, deduplicated: [keys], unresolved: [...] }.
 */
export function attributeExposure(holdings, index, limits) {
  const seen = new Set();
  const dedup = [];
  const unresolved = [];
  const total = new Map();
  const credit = (id, units) => total.set(id, add(total.get(id) || ZERO, units));
  const spread = (subject_id, amount, key) => {
    const r = resolve(subject_id, index, limits);
    if (r.state !== 'resolved') { unresolved.push({ observation_key: key, subject_id, ...r }); return; }
    if (!r.weights.length) { credit(subject_id, amount); return; } // an underlying held directly
    for (const w of r.weights) credit(w.subject_id, mul(amount, w.units));
  };
  for (const h of holdings || []) {
    if (!h.observation_key) { unresolved.push({ subject_id: h.subject_id ?? null, state: 'unkeyed_observation' }); continue; }
    if (seen.has(h.observation_key)) { dedup.push(h.observation_key); continue; }
    seen.add(h.observation_key);
    const legs = h.type === 'lp' ? h.legs || [] : [{ subject_id: h.subject_id, amount: h.amount }];
    for (const l of legs) {
      const a = parseDecimal(l.amount);
      if (!a) { unresolved.push({ observation_key: h.observation_key, subject_id: l.subject_id, state: 'amount_not_exact' }); continue; }
      spread(l.subject_id, a, h.observation_key);
    }
  }
  return {
    state: unresolved.length ? 'partial' : 'complete',
    exposure: Object.fromEntries([...total.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, ratString(v)])),
    deduplicated: dedup, unresolved,
  };
}

/**
 * Cohort supply without double counting. A representation's supply is a claim
 * on its IMMEDIATE underlying (one hop), never added to the canonical supply
 * and never propagated further: wstETH is a claim on stETH that is already
 * inside stETH's supply, which is itself a claim on ETH. Claims on a subject
 * exceeding that subject's own supply are a #111 divergence. Loops and
 * unusable edges are reported, not guessed.
 * supplies: [{ subject_id, supply: "decimal", source, as_of }].
 */
export function cohortSupply(supplies, index, limits) {
  const own = new Map();
  const claims = new Map();
  const out = { canonical: {}, claims: {}, divergent: [], unresolved: [] };
  // Redelivery (#621): an identical row counts once; two different rows for one subject are unresolved, not summed or picked.
  const rows = new Map();
  for (const s of supplies || []) { if (!s) continue; if (!rows.has(s.subject_id)) rows.set(s.subject_id, new Map()); rows.get(s.subject_id).set(stable(s), s); }
  const single = [];
  for (const [subject_id, v] of rows) {
    if (v.size > 1) out.unresolved.push({ subject_id, state: 'supply_rows_conflict' });
    else single.push([...v.values()][0]);
  }
  for (const s of single) {
    const amt = parseDecimal(s.supply);
    if (!amt) { out.unresolved.push({ subject_id: s.subject_id, state: 'amount_not_exact' }); continue; }
    const r = resolve(s.subject_id, index, limits);
    if (r.state !== 'resolved') { out.unresolved.push({ subject_id: s.subject_id, ...r }); continue; }
    own.set(s.subject_id, amt);
    for (const e of index.get(s.subject_id) || []) claims.set(e.to, add(claims.get(e.to) || ZERO, mul(amt, e.ratio)));
  }
  for (const [id, v] of own) if (!index.get(id)?.length) out.canonical[id] = ratString(v);
  for (const [id, v] of claims) {
    out.claims[id] = ratString(v);
    const c = own.get(id);
    if (!c) out.unresolved.push({ subject_id: id, state: 'underlying_supply_missing' });
    else if (v.n * c.d > c.n * v.d) out.divergent.push({ subject_id: id, claims: ratString(v), supply: ratString(c), route: '#111' });
  }
  return out;
}

// ── factor features ──────────────────────────────────────────────────────────

/**
 * Depeg of a position against its underlying from dated discount observations
 * (discount = 1 − position price ÷ (underlying price × exchange rate)).
 * Returns { max_discount, longest_below_days } — exact on the observation grid.
 */
export function depegFeature(series, threshold) {
  // An identical point delivered twice counts once (#621).
  const seen = new Set();
  const pts = (series || []).filter((p) => p && fin(p.discount) && !Number.isNaN(ms(p.t)))
    .filter((p) => { const k = `${ms(p.t)}|${p.discount}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => ms(a.t) - ms(b.t));
  if (pts.length < 2) return null;
  let max = 0, longest = 0, start = null;
  for (let i = 0; i < pts.length; i++) {
    max = Math.max(max, pts[i].discount);
    if (pts[i].discount > threshold) { if (start === null) start = ms(pts[i].t); longest = Math.max(longest, (ms(pts[i].t) - start) / DAY); }
    else start = null;
  }
  return { max_discount: max, longest_below_days: longest, observations: pts.length };
}

/** Largest single operator share of the validator set. */
export function operatorConcentration(operators) {
  const xs = listOf(operators).filter((o) => o && fin(o.stake) && o.stake >= 0);
  const tot = xs.reduce((s, o) => s + o.stake, 0);
  if (!xs.length || tot <= 0) return null;
  return { top_share: Math.max(...xs.map((o) => o.stake)) / tot, operators: xs.length };
}

/** Effective leverage of a recursive loop at loan-to-value `ltv` over `loops` iterations (geometric). */
export function loopLeverage(ltv, loops) {
  if (!fin(ltv) || ltv < 0 || ltv >= 1 || !Number.isInteger(loops) || loops < 0) return null;
  return (1 - ltv ** (loops + 1)) / (1 - ltv);
}

// ── thresholds ───────────────────────────────────────────────────────────────

/** Paths of thresholds left unset. */
export function unsetThresholds(P) {
  const need = [
    ['traversal', 'max_depth'], ['traversal', 'max_steps'], ['traversal', 'max_edge_age_days'],
    ['counterparty', 'instant_severity'], ['counterparty', 'queue_severity_per_day'], ['counterparty', 'no_redemption_severity'], ['counterparty', 'eoa_upgrade_severity'],
    ['leverage', 'full_severity_leverage'],
    ['slashing', 'concentration_limit'], ['slashing', 'concentration_severity'], ['slashing', 'history_severity'], ['slashing', 'base_severity'],
    ['depeg', 'threshold'], ['depeg', 'full_severity_discount'], ['depeg', 'full_severity_days'], ['depeg', 'max_age_days'],
    ['bridge', 'incident_lookback_days'], ['bridge', 'unremediated_severity'], ['bridge', 'remediated_severity'], ['bridge', 'min_signers'], ['bridge', 'few_signers_severity'],
  ];
  const out = need.filter(([a, b]) => !fin(P?.[a]?.[b])).map((x) => x.join('.'));
  const sm = P?.bridge?.security_model_severity;
  if (!sm || ['native', 'light_client', 'optimistic', 'multisig'].some((k) => !fin(sm[k]))) out.push('bridge.security_model_severity');
  return out;
}

// ── evaluation ───────────────────────────────────────────────────────────────

const STATE_RANK = { assessed: 0, stale: 1, insufficient: 2, conflicting: 3 };
const LEVELS = ['Low confidence', 'Medium confidence', 'High confidence'];

function exclusion(p) {
  if (EXCLUDED_INSTRUMENTS[p.instrument]) return { reason: EXCLUDED_INSTRUMENTS[p.instrument], reason_code: 'subject_excluded' };
  if (typeof p.underlying === 'string') return { reason: 'underlying_by_ticker', reason_code: 'subject_excluded' };
  if (p.wrapper_verified === false) return { reason: 'wrapper_unverified', reason_code: 'subject_excluded' };
  if (!POSITION_TYPES.includes(p.position_type)) return { reason: 'position_type_unknown', reason_code: 'subject_model_mismatch' };
  return null;
}

/**
 * Evaluate one position. ratings = { snapshot_id, items: { [subject_id]: { state, reason?, confidence_level?, dimensions: [{ key, state, severity, as_of }] } } }.
 * Returns { subject_id, subject_state, reason?, reason_code?, edges?, weights, dimensions, factors, confidence_level, notes, underlying_snapshot_id }.
 */
export function evaluatePosition(p, { edges, ratings, P, as_of }) {
  const base = { subject_id: p.subject_id, position_type: p.position_type ?? null, underlying_snapshot_id: ratings?.snapshot_id ?? null };
  const ex = exclusion(p);
  if (ex) return { ...base, subject_state: 'excluded', ...ex, dimensions: [], factors: {}, weights: [], notes: [] };
  const unset = unsetThresholds(P);
  if (unset.length) return { ...base, subject_state: 'withheld', reason: 'class_model_not_ready', reason_code: 'class_model_not_ready', unset, dimensions: [], factors: {}, weights: [], notes: [] };

  const t = ms(as_of);
  const notes = [];
  let lower = 0;

  // 1. Look-through: legs for an LP, edges for everything else.
  let weights, valuation = null;
  let lookEdges = [];
  if (p.position_type === 'lp') {
    // A pool state observed after the evaluation time was not known at it (#621).
    if (p.pool?.as_of && ms(p.pool.as_of) > ms(as_of)) return { ...base, subject_state: 'unresolved_underlying', reason: 'pool_state_after_evaluation_time', reason_code: 'required_dimension_insufficient', dimensions: [], factors: {}, weights: [], notes };
    const legs = lpLegs(p.pool || {});
    if (!legs) return { ...base, subject_state: 'unresolved_underlying', reason: 'pool_state_unusable', reason_code: 'required_dimension_insufficient', dimensions: [], factors: {}, weights: [], notes };
    weights = legs.filter((l) => l.amount > 0).map((l) => ({ subject_id: l.subject_id, amount: l.amount }));
    // Both legs come from one pool-state read: name it, so the valuation source is never implied.
    valuation = { method: 'pool_state', source: p.pool?.source ?? null, as_of: p.pool?.as_of ?? null };
    if (!dated(p.pool)) { lower++; notes.push('lp_pool_state_unsourced'); }
  } else {
    const index = lookthroughIndex(edges, as_of);
    if (!index.get(p.subject_id)?.length) {
      return { ...base, subject_state: 'excluded', reason: 'no_lookthrough_edge', reason_code: 'subject_model_mismatch', dimensions: [], factors: {}, weights: [], notes };
    }
    const r = resolve(p.subject_id, index, { max_depth: P.traversal.max_depth, max_steps: P.traversal.max_steps });
    if (r.state === 'unresolved_loop' || r.state === 'unresolved_depth') {
      return { ...base, subject_state: r.state, reason: r.reason, reason_code: 'required_dimension_insufficient', edges: r.edges, steps: r.steps, dimensions: [], factors: {}, weights: [], notes };
    }
    if (r.state === 'edge_unusable') return { ...base, subject_state: 'withheld', reason: r.reason, reason_code: r.reason_code, edges: r.edges, dimensions: [], factors: {}, weights: [], notes };
    const old = r.edges_used.filter((e) => (t - ms(e.observed_at)) / DAY > P.traversal.max_edge_age_days);
    if (old.length) return { ...base, subject_state: 'withheld', reason: 'exchange_rate_stale', reason_code: 'input_stale', edges: old.map((e) => e.ref), dimensions: [], factors: {}, weights: [], notes };
    weights = r.weights.map((w) => ({ subject_id: w.subject_id, units_per_unit: w.units_per_unit, paths: w.paths }));
    lookEdges = r.edges_used;
    if (r.depth > 1) { lower++; notes.push('multi_hop_lookthrough'); }
  }

  // 2. Underlying ratings from one snapshot. Missing → unresolved; withheld → inherited.
  const items = ratings?.items || {};
  const missing = weights.filter((w) => !items[w.subject_id]);
  if (missing.length) return { ...base, subject_state: 'unresolved_underlying', reason: 'underlying_not_in_snapshot', reason_code: 'required_dimension_insufficient', missing: missing.map((w) => w.subject_id), dimensions: [], factors: {}, weights, notes };
  const withheld = weights.filter((w) => items[w.subject_id].state !== 'rated');
  if (withheld.length) {
    const first = items[withheld[0].subject_id];
    return { ...base, subject_state: 'underlying_withheld', reason: 'underlying_withheld', reason_code: first.reason || 'required_dimension_insufficient',
      withheld: withheld.map((w) => ({ subject_id: w.subject_id, state: items[w.subject_id].state, reason: items[w.subject_id].reason ?? null })), dimensions: [], factors: {}, weights, notes };
  }
  // Worst-of across every underlying with non-zero weight and every one of its dimensions.
  let worstSev = -1, worstState = 'assessed', oldest = null;
  for (const w of weights) {
    const it = items[w.subject_id];
    const c = LEVELS.indexOf(it.confidence_level);
    if (c !== -1 && c < 2) lower = Math.max(lower, 2 - c);
    for (const d of it.dimensions || []) {
      if (d.state === 'not_applicable') continue;
      if ((STATE_RANK[d.state] ?? 2) > STATE_RANK[worstState]) worstState = d.state in STATE_RANK ? d.state : 'insufficient';
      if (d.state === 'assessed' && fin(d.severity)) worstSev = Math.max(worstSev, d.severity);
      if (d.as_of && (!oldest || ms(d.as_of) < ms(oldest))) oldest = d.as_of;
    }
  }
  const dims = [];
  const factors = {};
  const push = (key, state, severity, extra = {}) => {
    factors[key] = { state, ...extra };
    dims.push({ key, state, as_of: extra.as_of || as_of, ...(state === 'assessed' ? { severity: clamp(severity) } : {}), ...(state === 'conflicting' ? { conflict: true } : {}) });
  };
  if (worstSev < 0 && worstState === 'assessed') push('underlying', 'insufficient', null, { reason: 'underlying_has_no_assessed_dimension' });
  else push('underlying', worstState, worstSev, { as_of: oldest || as_of, subjects: weights.map((w) => w.subject_id) });

  // 3. Wrapper factors, only where the matrix says they apply.
  const app = APPLICABILITY[p.position_type];
  // Point in time (#621): a factor fact dated after the evaluation time is not known yet and is read as absent.
  const known = (f) => (dated(f) && ms(f.as_of) <= t ? f : null);
  const F = Object.fromEntries(Object.entries(p.factors || {}).map(([k, f]) => [k, known(f)]));
  const stale = (f, maxDays) => (t - ms(f.as_of)) / DAY > maxDays;

  if (app.counterparty) {
    const c = F.counterparty;
    if (!dated(c) || !['instant', 'queue', 'none'].includes(c.redemption)) push('counterparty', 'insufficient', null, { reason: 'redemption_path_unknown' });
    else {
      const red = c.redemption === 'instant' ? P.counterparty.instant_severity : c.redemption === 'none' ? P.counterparty.no_redemption_severity
        : nonNegative(c.queue_days) ? P.counterparty.instant_severity + c.queue_days * P.counterparty.queue_severity_per_day : null;
      if (typeof c.eoa_upgrade !== 'boolean') { lower++; notes.push('upgrade_control_unstated'); }
      if (red === null) push('counterparty', 'insufficient', null, { reason: 'queue_length_unknown' });
      else push('counterparty', 'assessed', Math.max(red, c.eoa_upgrade ? P.counterparty.eoa_upgrade_severity : 0), { redemption: c.redemption, queue_days: c.queue_days ?? null, eoa_upgrade: !!c.eoa_upgrade, as_of: c.as_of, source: c.source });
    }
  } else push('counterparty', 'not_applicable', null);

  if (app.leverage) {
    const l = F.leverage;
    if (!dated(l)) push('leverage', 'insufficient', null, { reason: 'leverage_unknown' });
    else {
      const lev = l.recursive ? loopLeverage(l.ltv, l.loops) : fin(l.stated_leverage) ? l.stated_leverage : null;
      if (!fin(lev) || lev < 1) push('leverage', 'insufficient', null, { reason: 'leverage_not_computable' });
      else push('leverage', 'assessed', (lev - 1) / (P.leverage.full_severity_leverage - 1) * 100, { leverage: fin(lev * 1e6) ? Math.round(lev * 1e6) / 1e6 : lev, recursive: !!l.recursive,
        // Leverage = gross exposure ÷ holder equity, both per unit of equity committed.
        basis: l.recursive ? { numerator: 'gross_exposure', denominator: 'initial_equity', method: 'geometric_loop', ltv: l.ltv, loops: l.loops }
          : { numerator: 'gross_exposure', denominator: 'equity', method: 'stated' },
        as_of: l.as_of, source: l.source });
    }
  } else push('leverage', 'not_applicable', null);

  if (app.slashing) {
    const s = F.slashing;
    const conc = s && operatorConcentration(s.operators);
    if (!dated(s) || !conc || !Array.isArray(s.history)) push('slashing', 'insufficient', null, { reason: 'validator_set_unknown' });
    // An operator whose stake cannot be read may be the largest one.
    else if (incompleteRecords(s.operators, (o) => nonNegative(o.stake))) push('slashing', 'insufficient', null, { reason: 'validator_set_incomplete' });
    else {
      const concSev = conc.top_share > P.slashing.concentration_limit ? P.slashing.concentration_severity : P.slashing.base_severity;
      const histSev = s.history.length && s.insurance_covers !== true ? P.slashing.history_severity : P.slashing.base_severity;
      push('slashing', 'assessed', Math.max(concSev, histSev),
        { top_operator_share: Math.round(conc.top_share * 1e6) / 1e6, operators: conc.operators, slashing_events: s.history.length,
          // The staking relationship(s) this validator evidence is about: the receipt edges on the look-through path.
          staking_edges: lookEdges.filter((e) => e.kind === 'receipt_of' || e.kind === 'underlying_of').map((e) => e.ref),
          as_of: s.as_of, source: s.source });
    }
  } else push('slashing', 'not_applicable', null);

  if (app.depeg) {
    const dp = F.depeg;
    const feat = dp && depegFeature(listOf(dp.series).filter((x) => x && ms(x.t) <= t), P.depeg.threshold);
    if (!dated(dp) || !feat) push('depeg', 'insufficient', null, { reason: 'discount_series_missing' });
    else if (incompleteRecords(dp.series, (x) => hasDate(x.t) && fin(x.discount))) push('depeg', 'insufficient', null, { reason: 'discount_series_incomplete' });
    else if (stale(dp, P.depeg.max_age_days)) push('depeg', 'stale', null, { reason: 'discount_series_stale', as_of: dp.as_of });
    else push('depeg', 'assessed', Math.max(feat.max_discount / P.depeg.full_severity_discount * 100, feat.longest_below_days / P.depeg.full_severity_days * 100), { ...feat, as_of: dp.as_of, source: dp.source });
  } else push('depeg', 'not_applicable', null);

  if (app.bridge) {
    const b = F.bridge;
    const smSev = b && P.bridge.security_model_severity[b.security_model];
    if (!dated(b) || !fin(smSev) || !Array.isArray(b.incidents) || !hasDate(b.incidents_reviewed_as_of)) push('bridge', 'insufficient', null, { reason: 'bridge_security_unknown' });
    else if (ms(b.incidents_reviewed_as_of) > t) push('bridge', 'insufficient', null, { reason: 'incident_review_after_evaluation_time' });
    // An incident without a date or source is not "no incident recorded".
    else if (incompleteRecords(b.incidents, (i) => hasDate(i.date) && i.source)) push('bridge', 'insufficient', null, { reason: 'incident_record_incomplete' });
    // A multisig bridge's signer threshold is its security; unknown is insufficient, never "enough signers".
    else if (b.security_model === 'multisig' && !fin(b.threshold)) push('bridge', 'insufficient', null, { reason: 'multisig_threshold_unknown' });
    else {
      const recent = b.incidents.filter((i) => ms(i.date) <= t && (t - ms(i.date)) / DAY <= P.bridge.incident_lookback_days);
      const incSev = !recent.length ? 0 : recent.some((i) => i.remediated !== true) ? P.bridge.unremediated_severity : P.bridge.remediated_severity;
      const signers = b.security_model === 'multisig' && fin(b.threshold) && b.threshold < P.bridge.min_signers ? P.bridge.few_signers_severity : 0;
      push('bridge', 'assessed', Math.max(smSev, incSev, signers), {
        security_model: b.security_model, canonical: !!b.canonical, incidents_in_lookback: recent.length,
        bridge_id: b.bridge_id ?? null, bridge_edges: lookEdges.filter((e) => e.kind === 'bridged_from').map((e) => e.ref),
        statement: recent.length ? null : `No bridge incident recorded as of ${String(b.incidents_reviewed_as_of).slice(0, 10)}.`, as_of: b.as_of, source: b.source,
      });
    }
  } else push('bridge', 'not_applicable', null);

  return { ...base, subject_state: 'assessable', weights, ...(valuation ? { valuation } : {}), dimensions: dims, factors, notes, confidence_level: LEVELS[Math.max(0, 2 - lower)] };
}

/** decide() input for an assessable position; null otherwise. */
export function toDecideInput(ev, { as_of, gate_passed, model_state, coverage, sources, history_days }) {
  if (ev.subject_state !== 'assessable') return null;
  return {
    now: as_of, subject: { type: 'asset', class: 'derivative_position', excluded_by: null },
    model: { subject_types: ['asset'], classes: ['derivative_position'], gate_passed, state: model_state },
    override: null, coverage, sources, history_days, dimensions: ev.dimensions,
  };
}
