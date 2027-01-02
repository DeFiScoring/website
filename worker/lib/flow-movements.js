// Chain records → the movements flow-reconcile.js reads (#849, parent #843).
//
// Contract: docs/data-contracts/flow-movements.md. Pure: no network, no storage,
// no clock. It establishes what moved. It does not guess why:
//   * a transaction whose trace or receipt is incomplete gives movements with
//     traced: false, so reconcile() keeps them out of every total. Value moved
//     inside a contract call leaves no event, so without the trace nobody knows
//     whether the events are the whole story;
//   * a value that is missing gives a movement without it, which reconcile()
//     quarantines. It is never 0 and never dropped;
//   * a purpose, a venue or what arrived from a token that takes a fee is used
//     only with the evidence the caller names.
// Every such case is also listed in `gaps` with the reference it concerns.
//
// Transaction record: { chain, hash, block: { number, hash }, from, to,
//   created?: address (contract creation), value, fee: base units | null,
//   status: "ok" | "failed", logs: [getLogs rows of this transaction],
//   logs_complete: true (the whole receipt, not a filtered read),
//   trace: null | { complete: true, calls: [{ path: [], type, from, to, value, reverted? }] } }
// `path` is the position in the call tree: [] the transaction itself, [0, 2]
// the third call of its first call.

import { valueDigest } from './chain/input-trace.js';
import { movementProblems } from './flow-reconcile.js';

export const FLOW_MOVEMENTS_SCHEMA = 'flow-movements/1';

// An event keeps its own log index, so a reference can be looked up in the
// receipt. What has no log gets an index far above any log index.
export const NO_LOG_INDEX = Object.freeze({ fee: 1e12, value: 1e12 + 1, internal: 1e12 + 2 });
export const FEE_RECIPIENT = 'protocol:fee';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const UNITS = /^(0|[1-9]\d*)$/;
const low = (x) => String(x).toLowerCase();
const isAddress = (x) => typeof x === 'string' && ADDRESS.test(x);
const isHash = (x) => typeof x === 'string' && HASH.test(x);
const isUnits = (x) => typeof x === 'string' && UNITS.test(x);
const filled = (x) => typeof x === 'string' && x.trim().length > 0;
// Calls that hand over value. A delegate call only repeats the value of its
// parent, and a callcode sends it to the caller itself.
const MOVES_VALUE = new Set(['call', 'create', 'create2', 'selfdestruct']);
const CALL_TYPES = new Set([...MOVES_VALUE, 'delegatecall', 'staticcall', 'callcode']);

/** Base units to an exact decimal string, or null when the units or decimals are not known. */
export function fromUnits(units, decimals) {
  if (!isUnits(units) || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  const s = units.padStart(decimals + 1, '0');
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : '';
  return s.slice(0, s.length - decimals) + (frac ? '.' + frac : '');
}

function recordProblems(t) {
  if (!t || typeof t !== 'object') return ['not a transaction record'];
  const p = [];
  if (!filled(t.chain)) p.push('missing chain');
  if (!isHash(t.hash)) p.push('missing transaction hash');
  if (!t.block || !Number.isSafeInteger(t.block.number) || t.block.number < 0 || !isHash(t.block.hash)) p.push('missing block');
  if (!isAddress(t.from)) p.push('missing sender');
  if (t.status !== 'ok' && t.status !== 'failed') p.push('missing status');
  if (!Array.isArray(t.logs)) p.push('missing logs');
  return p;
}

/** The call tree, checked against the transaction: { calls } in tree order, or { problem }. */
function readTrace(t) {
  if (!t.trace) return { problem: 'trace missing' };
  if (t.trace.complete !== true || !Array.isArray(t.trace.calls)) return { problem: 'trace incomplete' };
  const at = new Map();
  for (const c of t.trace.calls) {
    if (!c || !Array.isArray(c.path) || !c.path.every((i) => Number.isSafeInteger(i) && i >= 0) || !CALL_TYPES.has(low(c.type))
      || !isAddress(c.from) || !isAddress(c.to) || !isUnits(c.value)) return { problem: 'trace has an unreadable call' };
    const k = c.path.join('.');
    if (at.has(k)) return { problem: 'trace has two calls at one position' };
    at.set(k, c);
  }
  const root = at.get('');
  if (!root || low(root.from) !== low(t.from) || low(root.to) !== low(t.to ?? t.created) || root.value !== t.value || root.reverted) return { problem: 'trace does not match the transaction' };
  // A missing sibling or parent is a call nobody read.
  for (const c of at.values()) {
    if (!c.path.length) continue;
    const parent = c.path.slice(0, -1), i = c.path.at(-1);
    if (!at.has(parent.join('.')) || (i > 0 && !at.has([...parent, i - 1].join('.')))) return { problem: 'trace has a gap' };
  }
  const order = (a, b) => { for (let i = 0; ; i++) { if (i === a.path.length || i === b.path.length) return a.path.length - b.path.length; if (a.path[i] !== b.path[i]) return a.path[i] - b.path[i]; } };
  // A call is made by the contract whose code runs. A delegate call runs other code in the name of the one that made it.
  const runs = (c) => (!c.path.length || !['delegatecall', 'callcode'].includes(low(c.type)) ? low(c.to) : runs(at.get(c.path.slice(0, -1).join('.'))));
  for (const c of at.values()) if (c.path.length && low(c.from) !== runs(at.get(c.path.slice(0, -1).join('.')))) return { problem: 'trace has a call from another contract' };
  // A reverted call takes everything below it back.
  const undone = (c) => c.path.some((_, i) => at.get(c.path.slice(0, i + 1).join('.')).reverted);
  return { calls: [...at.values()].filter((c) => c.path.length).sort(order).map((c) => ({ ...c, undone: undone(c) })) };
}

/** The logs of one transaction, once each and in order: { logs } or { problem }. */
function readLogs(t) {
  const seen = new Map();
  for (const l of t.logs) {
    if (!l || !Number.isSafeInteger(l.logIndex) || l.logIndex < 0 || l.logIndex >= NO_LOG_INDEX.fee || !isAddress(l.address)) return { problem: 'a log is unreadable' };
    if (low(l.blockHash) !== low(t.block.hash) || l.removed === true) return { problem: 'a log belongs to another block' };
    if (l.transactionHash == null || low(l.transactionHash) !== low(t.hash)) return { problem: 'a log belongs to another transaction' };
    const d = valueDigest(l);
    if (seen.has(l.logIndex) && seen.get(l.logIndex).d !== d) return { problem: 'two logs share one index' };
    seen.set(l.logIndex, { d, l });
  }
  const logs = [...seen.values()].map((x) => x.l).sort((a, b) => a.logIndex - b.logIndex);
  // The logs of one transaction are numbered without holes.
  return logs.some((l, i) => l.logIndex !== logs[0].logIndex + i) ? { problem: 'a log is missing' } : { logs };
}

/**
 * The venues that only swapped in this transaction. A venue that also emitted
 * anything else (liquidity added or removed, an unknown event) is not one: its
 * transfers may not be a swap.
 */
function swapVenues(logs, venues, chain) {
  const out = new Set();
  for (const v of venues) {
    if (v.chain !== chain || !isAddress(v.address) || !isHash(v.swap_topic) || !filled(v.evidence_ref)) continue;
    const own = logs.filter((l) => low(l.address) === low(v.address));
    const neutral = new Set((v.neutral_topics ?? []).map(low));
    const topic = (l) => (Array.isArray(l.topics) ? low(l.topics[0]) : null);
    if (own.some((l) => topic(l) === low(v.swap_topic)) && own.every((l) => topic(l) === low(v.swap_topic) || neutral.has(topic(l)))) out.add(low(v.address));
  }
  return out;
}

/**
 * @param transactions  transaction records, in any order
 * @param members       the wallets of the book (the same list reconcile() gets)
 * @param assets        [{ chain, address | native: true, asset_id, decimals, takes_fee }]: verified contracts only. takes_fee is false only when that is known
 * @param venues        [{ chain, address, swap_topic, neutral_topics?, evidence_ref }]: verified pools only
 * @param purposes      { [reference]: { purpose, on_behalf_of?, evidence_ref } }
 * @param arrivals      { [reference]: { units, evidence_ref } }: what arrived, for a token that takes a fee
 * @returns { schema, movements, gaps: [{ ref, reason }] }, independent of input order
 */
export function movementsFrom({ transactions, members, assets = [], venues = [], purposes = {}, arrivals = {} }) {
  if (!Array.isArray(transactions) || !members) throw new TypeError('flow-movements: transactions and members required');
  const book = new Set([...members].map(low));
  const assetAt = new Map();
  for (const a of assets) {
    const k = `${a.chain}|${a.native ? 'native' : low(a.address)}`;
    // Two entries for one contract: neither is taken.
    assetAt.set(k, assetAt.has(k) ? null : a);
  }
  const movements = [], gaps = [];
  for (const t of transactions) {
    const problems = recordProblems(t);
    if (problems.length) { gaps.push({ ref: isHash(t?.hash) ? `${t.chain ?? '?'}:${low(t.hash)}` : null, reason: `incomplete transaction record: ${problems.join(', ')}` }); continue; }
    const { chain } = t, hash = low(t.hash), txRef = `${chain}:${hash}`;
    const native = assetAt.get(`${chain}|native`);
    const { logs, problem: logProblem } = readLogs(t);
    const moved = t.status === 'ok';
    const { calls, problem: traceProblem } = moved ? readTrace(t) : { calls: [] };
    // A transfer of a verified token that cannot be read moved an unknown amount, so the rest is not the whole story.
    const unread = (logs ?? []).filter((l) => l.event !== 'Transfer' && Array.isArray(l.topics) && low(l.topics[0]) === TRANSFER_TOPIC);
    const untraced = [
      ...(unread.some((l) => assetAt.has(`${chain}|${low(l.address)}`)) ? ['a transfer of a verified token cannot be read'] : []),
      ...(logProblem ? [logProblem] : []),
      ...(moved && t.logs_complete !== true ? ['receipt logs incomplete'] : []),
      ...(traceProblem ? [traceProblem] : []),
      ...(!moved && t.logs.length ? ['a failed transaction has logs'] : []),
      ...(!isUnits(t.value) ? ['missing transaction value'] : []),
    ];
    for (const reason of untraced) gaps.push({ ref: txRef, reason });
    const evidence_revision = valueDigest({
      chain, hash, block: { number: t.block.number, hash: low(t.block.hash) }, from: low(t.from), to: t.to == null ? null : low(t.to), created: t.created == null ? null : low(t.created),
      value: t.value ?? null, fee: t.fee ?? null, status: t.status, logs: logs ?? t.logs, logs_complete: t.logs_complete === true, calls: calls ?? null,
    });
    const add = (event_index, kind, from, to, asset, units, more = {}) => {
      const ref = `${txRef}:${event_index}`;
      const amount = asset ? fromUnits(units, asset.decimals) : null;
      const m = {
        chain, tx_hash: hash, event_index, kind, from: isAddress(from) ? low(from) : null, to: to === FEE_RECIPIENT ? to : isAddress(to) ? low(to) : null,
        asset_id: asset?.asset_id ?? null, amount, ...more, block: { number: t.block.number, hash: low(t.block.hash) }, evidence_revision,
      };
      // The fee is stated by the receipt. No inner call can change it.
      if (kind !== 'fee' && untraced.length) m.traced = false;
      if (!asset) gaps.push({ ref, reason: 'asset not verified' });
      else if (!isUnits(units)) gaps.push({ ref, reason: kind === 'fee' ? 'fee not stated' : 'amount not stated' });
      else for (const reason of movementProblems(m)) gaps.push({ ref, reason });
      movements.push(m);
      return m;
    };

    add(NO_LOG_INDEX.fee, 'fee', t.from, FEE_RECIPIENT, native, t.fee);
    if (!moved) continue;
    if (t.value !== '0') add(NO_LOG_INDEX.value, 'transfer', t.from, t.to ?? t.created, native, t.value);
    (calls ?? []).forEach((c, i) => {
      if (c.undone || c.value === '0' || !MOVES_VALUE.has(low(c.type))) return;
      add(NO_LOG_INDEX.internal + i, 'transfer', c.from, c.to, native, c.value);
    });

    const pools = logProblem ? new Set() : swapVenues(logs, venues, chain);
    const transfers = (logs ?? []).filter((l) => l.event === 'Transfer');
    for (const l of transfers) {
      const asset = assetAt.get(`${chain}|${low(l.address)}`);
      const from = low(l.from), to = low(l.to), ref = `${txRef}:${l.logIndex}`;
      // Between two pools a router may hold the token for a moment. That stop is no leg of its own: it
      // would count the same venue input twice. It stays a plain transfer, outside the route.
      const passing = pools.has(from) && !pools.has(to) && !book.has(to) && transfers.some((x) => low(x.address) === low(l.address) && low(x.from) === to && pools.has(low(x.to)));
      const leg = (pools.has(from) || pools.has(to)) && !passing;
      const m = add(l.logIndex, leg ? 'swap_leg' : 'transfer', l.from, l.to, asset, l.amount, leg ? { route_id: txRef } : {});
      // Only a clear "no" means that what was sent also arrived.
      if (asset && asset.takes_fee !== false) {
        const got = arrivals[ref];
        const amount = got && filled(got.evidence_ref) ? fromUnits(got.units, asset.decimals) : null;
        if (amount === null) { m.traced = false; gaps.push({ ref, reason: asset.takes_fee === true ? 'the token takes a fee and what arrived is not proven' : 'it is not known whether the token takes a fee' }); }
        else { m.received_amount = amount; m.arrival_evidence = got.evidence_ref; }
      }
      const why = purposes[ref];
      if (why && !leg) {
        if (!filled(why.evidence_ref) || !['deposit', 'withdrawal', 'repayment'].includes(why.purpose)) gaps.push({ ref, reason: 'purpose has no evidence' });
        else Object.assign(m, { purpose: why.purpose, purpose_evidence: why.evidence_ref, ...(isAddress(why.on_behalf_of) ? { on_behalf_of: low(why.on_behalf_of) } : {}) });
      }
    }
    // An NFT, or a token that breaks the standard.
    for (const l of unread) gaps.push({ ref: `${txRef}:${l.logIndex}`, reason: 'transfer without a fungible amount' });
    // A member who also paid or received the native asset gave or got more than the legs say. Which part belongs
    // to the swap is not known, so the route stays open.
    const legs = movements.filter((m) => m.route_id === txRef && m.tx_hash === hash);
    if (legs.length && movements.some((m) => m.chain === chain && m.tx_hash === hash && m.kind === 'transfer' && m.event_index >= NO_LOG_INDEX.value && (book.has(m.from) !== book.has(m.to)))) {
      for (const m of legs) m.route_candidates = [txRef, `${txRef}:native`];
      gaps.push({ ref: txRef, reason: 'part of the swap may be in the native asset' });
    }
  }
  const sortKey = (m) => `${m.chain}:${m.tx_hash}:${String(m.event_index).padStart(16, '0')}:${m.evidence_revision}`;
  const by = (f) => (a, b) => (f(a) < f(b) ? -1 : f(a) > f(b) ? 1 : 0);
  return { schema: FLOW_MOVEMENTS_SCHEMA, movements: movements.sort(by(sortKey)), gaps: gaps.sort(by((g) => `${g.ref}|${g.reason}`)) };
}
