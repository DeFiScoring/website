// Transfer, wallet-boundary and multi-hop swap reconciliation (#849, parent #843).
//
// Classifies each movement relative to the effective book membership (#844)
// and keeps three things apart that pool-level data mixes up:
//   venue legs              every hop a router touched (pool inputs/outputs)
//   economic transactions   what the member actually gave and received, net per
//                           asset over a split route or a refund
//   external contributions  money entering or leaving the book from outside
// Nothing is guessed: a movement whose economic purpose is not established is
// `unresolved`; anything that does not reconcile is quarantined with its reasons.
//
// Movement: { chain, tx_hash, event_index, kind: transfer|swap_leg|fee,
//   from, to, asset_id, amount: "decimal", route_id?, route_candidates?,
//   purpose?: deposit|withdrawal|repayment, on_behalf_of?, received_amount?,
//   traced?: boolean (false = trace coverage missing) }

import { dec, str, strExact } from './loan-health.js';
import { hashOf, opaqueRef } from './pi-hash.js';

const normalizedTx = (m) => /^0x[0-9a-f]+$/i.test(m.tx_hash) ? m.tx_hash.toLowerCase() : m.tx_hash;
const key = (m) => `${m.chain}:${normalizedTx(m)}:${m.event_index}`;
const keyable = (m) => typeof m?.chain === 'string' && Boolean(m.chain) &&
  typeof m.tx_hash === 'string' && Boolean(m.tx_hash) && Number.isSafeInteger(m.event_index) && m.event_index >= 0;
const transaction = (m) => JSON.stringify([m.chain, normalizedTx(m)]);
const validRoute = (m) => typeof m.route_id === 'string' && m.route_id.trim().length > 0;

const KINDS = new Set(['transfer', 'swap_leg', 'fee']);
const DECIMAL = /^\d+(\.\d+)?$/;

/**
 * The fields every movement needs before it can be keyed or classified.
 * Returns the list of problems; empty means the movement is complete. An
 * incomplete record is quarantined with these reasons, never keyed: two
 * records both missing an event index must not collapse into one "duplicate".
 */
export function movementProblems(m) {
  const p = [];
  if (!m || typeof m !== 'object') return ['not a movement record'];
  if (typeof m.chain !== 'string' || !m.chain) p.push('missing chain');
  if (typeof m.tx_hash !== 'string' || !m.tx_hash) p.push('missing transaction hash');
  if (!Number.isSafeInteger(m.event_index) || m.event_index < 0) p.push('missing or invalid event index');
  if (!KINDS.has(m.kind)) p.push('unknown movement kind');
  if (typeof m.asset_id !== 'string' || !m.asset_id) p.push('missing asset');
  if (typeof m.amount !== 'string' || !DECIMAL.test(m.amount) || dec(m.amount) === null) p.push('amount is not a supported decimal string');
  if (m.from == null || m.to == null) p.push('missing origin or destination');
  if (m.kind === 'swap_leg' && !validRoute(m)) p.push('missing route ID');
  return p;
}

/**
 * What arrived, when a token takes a fee on transfer: { got, lost } in exact
 * units, or null when it does not reconcile. More received than sent is not a
 * fee, it is unexplained value.
 */
function arrival(m) {
  const sent = dec(m.amount), got = dec(m.received_amount ?? m.amount);
  return sent === null || got === null || got < 0n || got > sent ? null : { got, lost: sent - got };
}

export function reconcile({ members, movements, branch, include_account_attribution = false }) {
  // Membership is matched case-insensitively: a checksummed address is the same wallet.
  const book = new Set([...members].map((a) => String(a).toLowerCase()));
  const inBook = (a) => book.has(String(a).toLowerCase());
  const out = { internal: [], contributions: [], withdrawals: [], unresolved: [], legs: [], economic: [], costs: [], quarantine: [], duplicates: [] };
  const routes = new Map();
  let incomplete = 0;
  const byReceipt = new Map();
  const malformedIdentities = new Set();
  const blockedRoutes = new Set();
  const blockedTransactions = new Set();
  const blockRoute = (m) => {
    if (m?.kind !== 'swap_leg') return;
    if (validRoute(m)) blockedRoutes.add(m.route_id);
    else if (m.chain && m.tx_hash) blockedTransactions.add(transaction(m));
  };
  for (const m of movements) {
    const problems = movementProblems(m);
    if (problems.length) {
      out.quarantine.push({ ref: `incomplete_${++incomplete}`, reason: `incomplete movement record: ${problems.join(', ')}` });
      blockRoute(m);
      if (keyable(m)) malformedIdentities.add(key(m));
      continue;
    }
    const k = key(m);
    if (!byReceipt.has(k)) byReceipt.set(k, []);
    byReceipt.get(k).push(m);
  }
  // Resolve receipt identity before any economic classification. Exact
  // redeliveries count once; conflicting content has no preferred arrival.
  for (const [k, receipts] of byReceipt) {
    const digests = new Set(receipts.map((m) => hashOf({ ...m, tx_hash: normalizedTx(m) })));
    if (digests.size !== 1 || malformedIdentities.has(k)) {
      out.quarantine.push({ ref: k, reason: 'conflicting receipt content' });
      for (const m of receipts) blockRoute(m);
      continue;
    }
    for (let i = 1; i < receipts.length; i++) out.duplicates.push(k);
    const m = receipts[0];
    if (m.traced === false) {
      out.quarantine.push({ ref: k, reason: 'trace coverage missing' });
      blockRoute(m);
      continue;
    }
    if (m.kind === 'swap_leg') {
      if (Array.isArray(m.route_candidates) && m.route_candidates.length > 1) { out.quarantine.push({ ref: k, reason: `ambiguous route: ${m.route_candidates.length} viable routes` }); blockRoute(m); continue; }
      out.legs.push({ ref: k, route_id: m.route_id, from: m.from, to: m.to, asset_id: m.asset_id, amount: m.amount });
      if (!routes.has(m.route_id)) routes.set(m.route_id, []);
      // The member received what arrived, not what the pool sent.
      if (m.received_amount != null && inBook(m.to)) {
        if (!arrival(m)) { out.quarantine.push({ ref: k, reason: 'received amount does not reconcile with amount sent' }); blockRoute(m); }
        routes.get(m.route_id).push({ ...m, amount: m.received_amount });
      } else routes.get(m.route_id).push(m);
      continue;
    }
    const f = inBook(m.from), t = inBook(m.to);
    if (m.kind === 'fee') {
      // A fee is a cost of the book only when a member paid it. A fee paid by
      // anyone else is neither a book cost nor a transfer: it stays unresolved.
      if (f) out.costs.push({ ref: k, asset_id: m.asset_id, amount: m.amount, kind: 'explicit_fee' });
      else out.unresolved.push({ ref: k, direction: t ? 'in' : 'none', asset_id: m.asset_id, amount: m.amount, reason: 'fee not paid by a member' });
      continue;
    }
    if (m.on_behalf_of && inBook(m.on_behalf_of) && !f) {
      // A third party repaid a member's debt, or supplied for a member: an external contribution of what arrived.
      // Which of the two it was changes debt or collateral, so it is stated, not guessed.
      if (m.purpose !== 'deposit' && m.purpose !== 'repayment') { out.unresolved.push({ ref: k, direction: 'in', asset_id: m.asset_id, amount: m.amount, reason: 'economic purpose not established' }); continue; }
      const sent = dec(m.amount), got = dec(m.received_amount ?? m.amount);
      if (got === null || got < 0n || got > sent) { out.quarantine.push({ ref: k, reason: 'received amount does not reconcile with amount sent' }); continue; }
      out.contributions.push({ ref: k, asset_id: m.asset_id, amount: m.received_amount ?? m.amount, kind: m.purpose === 'deposit' ? 'external_deposit' : 'delegated_repayment' });
      continue;
    }
    if (f && t) {
      const recv = m.received_amount ?? m.amount;
      const a = arrival(m);
      if (!a) { out.quarantine.push({ ref: k, reason: 'received amount does not reconcile with amount sent' }); continue; }
      out.internal.push({ ref: k, asset_id: m.asset_id, amount: m.amount, received: recv });
      if (a.lost > 0n) out.costs.push({ ref: k, asset_id: m.asset_id, amount: strExact(a.lost), kind: 'fee_on_transfer' });
      continue;
    }
    if (!f && t && m.purpose === 'deposit') {
      // The book gained what arrived. A fee taken on the way in was the sender's cost.
      const a = arrival(m);
      if (!a) { out.quarantine.push({ ref: k, reason: 'received amount does not reconcile with amount sent' }); continue; }
      out.contributions.push({ ref: k, asset_id: m.asset_id, amount: m.received_amount ?? m.amount, kind: 'external_deposit', ...(a.lost > 0n ? { sent: m.amount } : {}) });
      continue;
    }
    if (f && !t && m.purpose === 'withdrawal') {
      // The book lost what was sent, whatever fee was taken on the way.
      if (!arrival(m)) { out.quarantine.push({ ref: k, reason: 'received amount does not reconcile with amount sent' }); continue; }
      out.withdrawals.push({ ref: k, asset_id: m.asset_id, amount: m.amount });
      continue;
    }
    out.unresolved.push({ ref: k, direction: f ? 'out' : t ? 'in' : 'none', asset_id: m.asset_id, amount: m.amount, reason: 'economic purpose not established' });
  }
  // Economic transaction per route: the member's own input and output only.
  for (const [route_id, legs] of [...routes.entries()].sort()) {
    const evidence = legs.map(key).sort();
    if (new Set(legs.map(transaction)).size !== 1) {
      out.quarantine.push({ ref: route_id, reason: 'route spans multiple transactions', evidence });
      continue;
    }
    if (blockedRoutes.has(route_id) || legs.some((l) => blockedTransactions.has(transaction(l)))) {
      out.quarantine.push({ ref: route_id, reason: 'route evidence incomplete', evidence });
      continue;
    }
    const userIn = legs.filter((l) => inBook(l.from));
    const userOut = legs.filter((l) => inBook(l.to));
    // Net per asset over the member's own legs, exact: a split route adds up
    // and a refund of unspent input comes off what was given. A swap has one
    // asset out and one in. Anything else is not guessed.
    const net = new Map();
    for (const l of userIn) net.set(l.asset_id, (net.get(l.asset_id) ?? 0n) - dec(l.amount));
    for (const l of userOut) net.set(l.asset_id, (net.get(l.asset_id) ?? 0n) + dec(l.amount));
    const gave = [...net].filter(([, v]) => v < 0n), received = [...net].filter(([, v]) => v > 0n);
    if (gave.length !== 1 || received.length !== 1) {
      out.quarantine.push({ ref: route_id, reason: `route has ${userIn.length} member inputs and ${userOut.length} member outputs, a net ${gave.length} assets given and ${received.length} received`, evidence });
      continue;
    }
    // One leg keeps the digits it was reported with.
    const side = ([asset_id, v]) => {
      const own = [...userIn, ...userOut].filter((l) => l.asset_id === asset_id);
      return { asset_id, amount: own.length === 1 ? own[0].amount : strExact(v < 0n ? -v : v) };
    };
    // The one wallet behind a side, or null when several moved that asset: the first is not credited for all.
    const walletOf = (asset_id) => {
      const refs = new Set([...userIn.map((l) => [l, l.from]), ...userOut.map((l) => [l, l.to])].filter(([l]) => l.asset_id === asset_id)
        .map(([l, a]) => opaqueRef('acct', `${l.chain}:${String(a).toLowerCase()}`)));
      return refs.size === 1 ? [...refs][0] : null;
    };
    const poolInputs = legs.filter((l) => !inBook(l.to) && l.asset_id).reduce((s, l) => s + (dec(l.amount) ?? 0n), 0n);
    out.economic.push({
      route_id, kind: 'swap', gave: side(gave[0]), received: side(received[0]),
      ...(include_account_attribution ? { accounts: { gave: walletOf(gave[0][0]), received: walletOf(received[0][0]) } } : {}),
      hops: legs.length, pool_leg_inputs_total: str(poolInputs, 2), note: 'pool-leg totals are venue activity, not member volume',
      // Source evidence (#852): every receipt the transaction was derived from, in event order.
      evidence: legs.slice().sort((x, y) => x.event_index - y.event_index).map(key),
    });
  }
  // Canonical order (#852): the manifest, and every chart point built from
  // it, must not depend on the order the movements arrived in.
  const byRef = (a, b) => (String(a.ref ?? a.route_id ?? a) < String(b.ref ?? b.route_id ?? b) ? -1 : String(a.ref ?? a.route_id ?? a) > String(b.ref ?? b.route_id ?? b) ? 1 : 0);
  for (const k of Object.keys(out)) out[k].sort(byRef);
  const body = { schema: 'flow-reconcile/1', branch: branch ?? null, ...out };
  return { ...body, manifest_hash: hashOf(body) };
}

/**
 * Flow-adjusted P&L: close − start − contributions + withdrawals, exact.
 * Refuses a missing or invalid capital base instead of returning a number.
 */
export function netPnl({ start, close, contributions = [], withdrawals = [] }) {
  const s = dec(start), c = dec(close);
  if (s === null || c === null || s <= 0n) return { ok: false, reason: 'invalid capital base' };
  const add = (xs) => {
    if (!Array.isArray(xs)) return null;
    let total = 0n;
    for (const x of xs) {
      const v = dec(x);
      if (v === null || v < 0n) return null;
      total += v;
    }
    return total;
  };
  const contributed = add(contributions), withdrawn = add(withdrawals);
  if (contributed === null || withdrawn === null) return { ok: false, reason: 'invalid flow' };
  return { ok: true, pnl: str(c - s - contributed + withdrawn, 2) };
}

/** Replay a replacement branch: both manifests are kept, never merged. */
export function replayBranches(runs) {
  return runs.map((r) => ({ branch: r.branch, manifest_hash: reconcile(r).manifest_hash, pnl: netPnl(r.valuation).pnl ?? null }));
}
