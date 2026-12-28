/**
 * Mechanism-specific network facts (#514). Pure: no I/O, no clock, no network.
 *
 * Contract: docs/models/network-facts.md. Card: docs/models/cards/network-profile.md.
 *
 * network-profile.js says whether a fact is there. This module says what a fact
 * may look like, what follows from the facts together, and which of them no
 * other fact can offset. It gives no overall value, and nothing here
 * describes a wallet or its owner.
 *
 *  - A value of the wrong shape is refused with its problems, not repaired.
 *  - What cannot be worked out is `not_known` and names the missing facts. An
 *    unknown share or an unwatched period widens a range; it is never left out.
 *  - A document states a fact. Only a read tied to a final block of the right
 *    chain and to a contract can be repeated by someone else.
 */
import { FACTORS, evaluateNetwork, inheritNetworkDependency } from './network-profile.js';

export const NETWORK_FACTS_VERSION = 'network-facts@0.1.0-draft';
export const MEASURE_STATES = Object.freeze(['computed', 'not_applicable', 'not_known']);
export const CRITICAL_STATES = Object.freeze(['present', 'absent', 'not_known', 'not_applicable']);
export const UPGRADE_HOLDERS = Object.freeze(['eoa', 'multisig', 'governance', 'timelock']);
/** Share of block production that must be exceeded to stop finality (pos) or to out-build the rest (pow). */
export const CONTROL_SHARE = Object.freeze({ pos: Object.freeze([1, 3]), pow: Object.freeze([1, 2]) });
/** Facts about a network that settles elsewhere which are held in contracts on its parent. */
export const PARENT_READ_FACTORS = Object.freeze(['proof_system_maturity', 'upgrade_control', 'challenge_window', 'forced_exit']);

const DAY = 86400;
const EPS = 1e-9;
const num = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const share = (x) => num(x) && x <= 1;
const count = (x) => Number.isSafeInteger(x) && x >= 0;
const obj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

// ── 1. what each fact may look like ─────────────────────────────────────────

const SHAPES = {
  stake_or_hash_participation: (v, p, mechanism) => {
    if (mechanism === 'pow' ? !(num(v) && v > 0) : !share(v)) p.push(mechanism === 'pow' ? 'hashrate_not_positive' : 'share_not_between_0_and_1');
  },
  producer_concentration: (v, p) => {
    if (!obj(v) || ![v.top1, v.top3, v.top5].every(share)) return p.push('share_not_between_0_and_1');
    const second = (v.top3 - v.top1) / 2, fourth = (v.top5 - v.top3) / 2; // mean of places 2–3, and of places 4–5
    if (v.top1 <= 0 || second < -EPS || fourth < -EPS || second > v.top1 + EPS || fourth > second + EPS) p.push('shares_not_in_order');
    if (v.unattributed !== undefined && !(share(v.unattributed) && v.top5 + v.unattributed <= 1 + EPS)) p.push('unattributed_share_impossible');
  },
  client_diversity: (v, p) => {
    if (!obj(v) || !Object.keys(v).length || !Object.values(v).every(share)) return p.push('share_not_between_0_and_1');
    if (Object.values(v).reduce((s, x) => s + x, 0) > 1 + EPS) p.push('shares_exceed_1');
  },
  upgrade_control: (v, p) => {
    if (!obj(v) || !UPGRADE_HOLDERS.includes(v.holder)) p.push('holder_unknown');
    if (!count(v?.delay_s)) p.push('delay_not_whole_seconds');
    if (v?.bypass !== undefined && !(Array.isArray(v.bypass) && v.bypass.every((b) => typeof b === 'string'))) p.push('bypass_not_a_list');
  },
  transaction_ordering: (v, p) => { if (!obj(v) || !count(v.operators) || v.operators < 1) p.push('operator_count_not_positive'); if (typeof v?.rule !== 'string') p.push('rule_not_stated'); },
  finality: (v, p) => { if (!['probabilistic', 'deterministic'].includes(v?.type)) p.push('finality_type_unknown'); if (!num(v?.seconds)) p.push('seconds_not_stated'); },
  reorg_history: (v, p) => {
    if (!count(v?.count) || !count(v?.max_depth) || !(num(v?.window_days) && v.window_days > 0)) return p.push('count_depth_or_window_not_stated');
    if ((v.count === 0) !== (v.max_depth === 0)) p.push('count_and_depth_disagree');
  },
  challenge_window: (v, p) => { if (!count(v)) p.push('delay_not_whole_seconds'); },
  forced_exit: (v, p) => {
    if (typeof v?.available !== 'boolean') return p.push('availability_not_stated');
    if (v.available ? !count(v.delay_s) : v.delay_s !== undefined) p.push(v.available ? 'delay_not_whole_seconds' : 'delay_without_an_exit');
  },
  recorded_halts: (v, p) => {
    if (!count(v?.count) || !num(v?.seconds) || !(num(v?.window_days) && v.window_days > 0)) return p.push('count_duration_or_window_not_stated');
    if ((v.count === 0) !== (v.seconds === 0)) p.push('count_and_duration_disagree');
    if (v.seconds > v.window_days * DAY) p.push('halted_longer_than_window');
    if (v.observed_days !== undefined && !(num(v.observed_days) && v.observed_days <= v.window_days && v.seconds <= v.observed_days * DAY + EPS)) p.push('observed_time_impossible');
  },
  security_budget: (v, p) => { if (!num(v?.issuance_per_day) || !num(v?.fees_per_day)) p.push('amount_not_stated'); },
  operator_economics: (v, p) => { if (!num(v?.revenue_per_day) || !num(v?.parent_cost_per_day)) p.push('amount_not_stated'); },
};

/** Why `value` cannot be a value of the factor; [] when it can. */
export function valueProblems(key, value, mechanism = null) {
  const f = FACTORS.find((x) => x.key === key);
  if (!f) return ['factor_unknown'];
  if (f.values) return f.values.includes(value) ? [] : ['value_not_in_list'];
  const p = [];
  SHAPES[key](value, p, mechanism);
  return p;
}

// ── 2. evidence ─────────────────────────────────────────────────────────────

/**
 * How far an observation can be checked by someone else.
 *   chain_read   a contract read at one final block of the chain that holds the fact
 *   stated       everything else that has a source
 * `chain_read` never rests on a name alone: an incomplete anchor is `stated` with its problems.
 */
export function evidenceOf(o, network) {
  const e = o?.evidence;
  if (!e) return { kind: 'stated', problems: [] };
  const holder = network.mechanism === 'settles_elsewhere' && PARENT_READ_FACTORS.includes(o.factor) ? network.parent : network.chain;
  const p = [];
  if (e.chain !== holder) p.push('read_from_another_chain');
  if (!count(e.block_number)) p.push('block_number_missing');
  if (!/^0x[0-9a-f]{64}$/i.test(e.block_hash || '')) p.push('block_hash_missing');
  if (!/^0x[0-9a-f]{40}$/i.test(e.contract || '')) p.push('contract_missing');
  if (e.final !== true) p.push('block_not_final');
  return p.length ? { kind: 'stated', problems: p } : { kind: 'chain_read', problems: [] };
}

/**
 * A `recorded_halts` value from halt records and from the periods nobody watched.
 * Overlapping reports of one halt count once. A halt without an end runs to the
 * end of the window. Unwatched time inside a recorded halt is known, not unwatched.
 * halts, gaps: [{ from, to }], ISO times; window: { from, to }. Null when a time is unreadable.
 */
export function haltsFromRecords(halts, gaps, window) {
  const a = Date.parse(window?.from), b = Date.parse(window?.to);
  if (!(b > a) || !Array.isArray(halts) || !Array.isArray(gaps)) return null;
  const read = (xs) => xs.map((x) => [Date.parse(x.from), x.to == null ? Math.max(b, Date.parse(x.from)) : Date.parse(x.to)]);
  const H = read(halts), G = read(gaps);
  if ([...H, ...G].some(([x, y]) => !(y >= x))) return null;
  const merge = (xs) => xs.map(([x, y]) => [Math.max(x, a), Math.min(y, b)]).filter(([x, y]) => y > x).sort((p, q) => p[0] - q[0])
    .reduce((out, [x, y]) => { const l = out[out.length - 1]; if (l && x <= l[1]) l[1] = Math.max(l[1], y); else out.push([x, y]); return out; }, []);
  const length = (xs) => merge(xs).reduce((s, [x, y]) => s + y - x, 0);
  const halted = length(H), unwatched = length([...H, ...G]) - halted;
  return { count: merge(H).length, seconds: halted / 1000, window_days: (b - a) / 864e5, observed_days: (b - a - unwatched) / 864e5 };
}

// ── 3. what follows from the facts ──────────────────────────────────────────

const na = (reason) => ({ state: 'not_applicable', reason });
const unknown = (needs) => ({ state: 'not_known', needs });

/** Fewest producers that together hold more than the control share, as a range the three stated shares allow. */
function producersNeeded(v, [n, d]) {
  const q = n / d, u = v.unattributed ?? 0, r = (x) => Math.round(x * 1e12) / 1e12;
  const mid = (v.top3 - v.top1) / 2, last = (v.top5 - v.top3) / 2;
  const least = [v.top1, v.top1 + mid, v.top3, v.top3 + last, v.top5];
  // Place 2 is at most place 1, and leaves place 3 at least the mean of places 4 and 5. Place 4 is at most place 3.
  const most = [v.top1, v.top1 + Math.min(v.top1, v.top3 - v.top1 - last), v.top3, v.top3 + Math.min(mid, v.top5 - v.top3), v.top5];
  const first = (xs, add) => { const i = xs.findIndex((x) => r(x + add) > r(q)); return i < 0 ? null : i + 1; };
  return { at_least: first(most, u) ?? 6, at_most: first(least, 0) };
}

function measures(network, value) {
  const L2 = network.mechanism === 'settles_elsewhere', out = {};
  const need = (...keys) => keys.filter((k) => value(k) === undefined);
  const pc = value('producer_concentration'), halts = value('recorded_halts');
  out.producers_to_control = L2 ? na('see transaction_ordering') : pc === undefined ? unknown(['producer_concentration'])
    : { state: 'computed', unit: 'producers', share_exceeded: CONTROL_SHARE[network.mechanism].join('/'), ...producersNeeded(pc, CONTROL_SHARE[network.mechanism]), unattributed_stated: pc.unattributed !== undefined };
  // Time between learning of an upgrade and the last moment an exit still completes. Below zero: too late.
  const miss = need('upgrade_control', 'forced_exit', 'challenge_window');
  const up = value('upgrade_control'), exit = value('forced_exit');
  out.exit_margin = !L2 ? na('no operator between user and chain')
    : exit?.available === false ? { state: 'computed', unit: 'seconds', seconds: null, reason: 'no_forced_exit' }
      : miss.length ? unknown(miss)
        : { state: 'computed', unit: 'seconds', seconds: (up.bypass?.length ? 0 : up.delay_s) - exit.delay_s - value('challenge_window'),
          // Without a statement on who can skip the delay, the margin can only be smaller.
          bound: up.bypass === undefined && up.delay_s > 0 ? 'at_most' : 'exact' };
  out.halted_share = halts === undefined ? unknown(['recorded_halts'])
    : { state: 'computed', unit: 'share of the window', window_days: halts.window_days, at_least: halts.seconds / (halts.window_days * DAY),
      at_most: halts.observed_days === undefined ? null : (halts.seconds + (halts.window_days - halts.observed_days) * DAY) / (halts.window_days * DAY) };
  return out;
}

/** Facts that no other fact offsets. Each is read alone; none is counted, weighted or added up. */
function criticalFacts(network, value, m) {
  const L2 = network.mechanism === 'settles_elsewhere';
  // True, false, or undefined for "not known". One true settles an "or", one false settles an "and".
  const or = (...xs) => (xs.includes(true) ? true : xs.includes(undefined) ? undefined : false);
  const and = (...xs) => (xs.includes(false) ? false : xs.includes(undefined) ? undefined : true);
  const of = (k, f) => { const v = value(k); return v === undefined ? undefined : f(v); };
  const margin = m.exit_margin;
  const late = margin.state !== 'computed' ? undefined : margin.seconds === null || margin.seconds < 0 ? true : margin.bound === 'at_most' ? undefined : false;
  const pr = m.producers_to_control, h = value('recorded_halts');
  const rows = [
    ['invalid_state_not_rejected', L2, or(of('proof_system', (v) => v === 'none'), of('proof_system_maturity', (v) => v === 'not_live'),
      and(of('proof_system', (v) => v === 'fraud'), of('challenge_window', (v) => v === 0))), ['proof_system', 'proof_system_maturity', 'challenge_window']],
    ['upgrade_before_users_can_leave', L2, late, ['upgrade_control', 'forced_exit', 'challenge_window']],
    ['one_operator_and_no_forced_exit', L2, and(of('transaction_ordering', (v) => v.operators === 1), of('forced_exit', (v) => !v.available)), ['transaction_ordering', 'forced_exit']],
    ['data_not_on_parent', L2, of('data_availability', (v) => v !== 'parent_chain'), ['data_availability']],
    ['one_producer_can_control', !L2, pr.state !== 'computed' ? undefined : pr.at_most === 1 ? true : pr.at_least > 1 && pr.unattributed_stated ? false : undefined, ['producer_concentration']],
    ['halt_recorded', true, h === undefined ? undefined : h.count > 0 ? true : h.observed_days === h.window_days ? false : undefined, ['recorded_halts']],
  ];
  const word = (x) => (x === undefined ? 'not_known' : x ? 'present' : 'absent');
  return rows.map(([code, applies, state, from]) => ({ code, state: applies ? word(state) : 'not_applicable', from }));
}

/**
 * Facts of one network. observations as in evaluateNetwork, each with an optional
 * `evidence` { chain, block_number, block_hash, contract, final }.
 */
export function readNetworkFacts(network, observations, { as_of, params } = {}) {
  const refused = [], kept = [];
  for (const o of observations || []) {
    // What is missing, undated or unsourced is for evaluateNetwork to name.
    const p = o?.value === undefined || o.value === null ? [] : valueProblems(o.factor, o.value, network.mechanism);
    if (p.length) refused.push({ factor: o.factor, source: o.source ?? null, as_of: o.as_of ?? null, problems: p }); else kept.push(o);
  }
  const profile = evaluateNetwork(network, kept, { as_of, params });
  const byKey = new Map(profile.dimensions.flatMap((d) => d.factors).map((f) => [f.key, f]));
  const value = (k) => { const f = byKey.get(k); return f && ['assessed', 'later_first_party'].includes(f.state) ? f.value : undefined; };
  const known = profile.dimensions.length > 0;
  const m = known ? measures(network, value) : {};
  const evidence = {};
  for (const [k, f] of byKey) {
    if (value(k) === undefined) continue;
    const mine = kept.filter((o) => o.factor === k && (o.network === undefined || o.network === network.chain) && f.sources.some((s) => s.source === o.source && s.as_of === o.as_of)).map((o) => evidenceOf(o, network));
    evidence[k] = mine.find((e) => e.kind === 'chain_read') ?? { kind: 'stated', problems: [...new Set(mine.flatMap((e) => e.problems))].sort() };
  }
  refused.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return { version: NETWORK_FACTS_VERSION, network: network.chain, profile, refused, measures: m, critical: known ? criticalFacts(network, value, m) : [], evidence };
}

/**
 * The network under a deployment and every network it settles to. reads: { [chain]: readNetworkFacts(...) }.
 * A parent's critical fact is the child's too, under the parent's name.
 */
export function readSettlementPath(chain, reads, opts = {}) {
  const profiles = Object.fromEntries(Object.entries(reads).map(([k, r]) => [k, r.profile]));
  const dependency = inheritNetworkDependency(chain, profiles, opts);
  const path = [...new Set(dependency.path)].filter((c) => reads[c]?.profile.network === c);
  const value = (c, k) => { const f = reads[c].profile.dimensions.flatMap((d) => d.factors).find((x) => x.key === k); return f && ['assessed', 'later_first_party'].includes(f.state) ? f.value : undefined; };
  const critical = path.flatMap((c) => reads[c].critical.filter((x) => x.state !== 'not_applicable').map((x) => ({ ...x, network: c })));
  // A state is settled when every window on the way up has passed and the base network is final.
  const whole = !!path.length && !['unresolved_loop', 'unresolved_depth'].includes(dependency.state) && reads[path[path.length - 1]].profile.mechanism !== 'settles_elsewhere'
    && path.every((c) => reads[c].profile.dimensions.length > 0);
  const parts = path.map((c) => [c, reads[c].profile.mechanism === 'settles_elsewhere' ? 'challenge_window' : 'finality']).map(([c, k]) => ({ network: c, fact: k, value: value(c, k) }));
  const needs = parts.filter((p) => p.value === undefined).map((p) => `${p.network}.${p.fact}`);
  const settled = !whole ? { state: 'not_known', needs: needs.length ? needs : ['base_network'] } : needs.length ? { state: 'not_known', needs }
    : { state: 'computed', unit: 'seconds', at_least: parts.reduce((s, p) => s + (p.fact === 'finality' ? p.value.seconds : p.value), 0) };
  const own = path.length ? value(path[0], 'finality') : undefined;
  return {
    version: NETWORK_FACTS_VERSION, network: chain, path, dependency: dependency.state, critical, settled_after: settled,
    // A stated finality shorter than the settlement path is an operator's confirmation, not finality.
    stated_finality_is_confirmation: settled.state !== 'computed' || own === undefined ? null : own.seconds < settled.at_least,
  };
}
