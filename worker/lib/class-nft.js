/**
 * NFT-collection class model, first slice (#192).
 *
 * Pure validator: no I/O. The subject is the COLLECTION. Nothing here values or
 * rates an individual token; every output carries the collection-level statement,
 * and a holdings figure is count × an indicative collection figure, labelled so.
 *
 * Rules held here (fixture-proven in test/class-nft.mjs):
 *  - Identity is a canonical registry collection id (#110). A marketplace
 *    "verified" flag is recorded as one source's opinion, never as identity.
 *  - Every sales feature is computed twice: raw, and after the published wash
 *    filters (self-trade, circular flow, reward-farming venue, zero-fee
 *    anomaly). The gap is reported; a gap above the limit is `wash_sensitive`
 *    and withholds; a smaller one lowers confidence.
 *  - No sales in the window is `observed_none`, dated, and never favourable.
 *  - Bid depth is reported at ≥ 3 quantities from executable bids only. The ask
 *    floor is never substituted for a bid and is never read for severity.
 *  - A provider floor of 0 while executed sales exist is `unavailable` from that
 *    source, never an observed zero.
 *  - Ownership concentration excludes marketplace escrow, staking and bridge holders.
 *  - Unknown inputs are `insufficient`, never a neutral default; any unset
 *    threshold abstains with `class_model_not_ready`.
 *  - Point in time and redelivery (#621): a sales, holder, bid, metadata or floor
 *    observation dated after the evaluation time is read as absent; an identical
 *    holder row delivered twice counts once.
 */
import { largestShare } from './concentration.js';

import { incompleteRecords, listOf, nonNegative } from './class-records.js';

export const DIMENSIONS = Object.freeze(['sales_activity', 'ownership_concentration', 'bid_depth', 'metadata_mutability']);
/** #177 common keys these map to; fungible-token dimensions are not applicable. */
export const COMMON_KEY_OF = Object.freeze({
  sales_activity: 'liquidity', ownership_concentration: 'concentration', bid_depth: 'liquidity', metadata_mutability: 'governance',
});
/** How a bid book was observed (S05-058). Anything else, or none, is published as unstated and lowers confidence. */
export const BID_METHODS = Object.freeze(['order_book_snapshot', 'marketplace_offers_api']);
export const NOT_APPLICABLE = Object.freeze(['peg_stability', 'reserve_backing', 'supply_unlocks']);
export const WASH_FILTERS = Object.freeze(['self_trade', 'circular_flow', 'reward_venue', 'zero_fee']);
export const EXCLUDED_HOLDER_KINDS = Object.freeze(['escrow', 'staking', 'bridge']);
export const COLLECTION_STATEMENT = 'Collection-level. It does not describe the value or risk of any individual token.';
export const INDICATIVE_LABEL = 'Indicative, collection-level';
const NFT_STANDARDS = ['erc721', 'erc1155'];

const DAY = 86400000;
const ms = (t) => Date.parse(t);
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));
const dated = (f) => f && f.source && f.as_of && !Number.isNaN(ms(f.as_of));
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const LEVELS = ['Low confidence', 'Medium confidence', 'High confidence'];
// Key-order-free spelling of a record, so an identical redelivery is recognised (#621).
const stable = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`) : JSON.stringify(v ?? null));

/** Paths of thresholds left unset. */
export function unsetThresholds(P) {
  const need = [
    ['window', 'days'], ['activity', 'min_trades'],
    ['wash', 'lower_confidence_gap'], ['wash', 'withhold_gap'], ['wash', 'zero_fee_min_price'], ['wash', 'circle_max_sales'],
    ['sales', 'healthy_supply_share'], ['sales', 'no_sales_severity'], ['sales', 'max_days_since_sale'], ['sales', 'stale_sale_severity'], ['sales', 'max_source_disagreement'], ['sales', 'max_age_days'],
    ['concentration', 'full_severity_top_share'], ['concentration', 'max_age_days'],
    ['bids', 'reference_quantity'], ['bids', 'full_severity_discount'], ['bids', 'no_bids_severity'], ['bids', 'max_age_days'],
    ['metadata', 'controlled_mutable_severity'], ['metadata', 'eoa_upgrade_severity'], ['metadata', 'max_age_days'],
    ['floor', 'max_age_days'],
  ];
  const out = need.filter(([a, b]) => !fin(P?.[a]?.[b])).map((x) => x.join('.'));
  if (!Array.isArray(P?.wash?.reward_venues)) out.push('wash.reward_venues');
  const q = P?.bids?.quantities;
  if (!Array.isArray(q) || q.length < 3 || q.some((x) => !Number.isInteger(x) || x <= 0) || !q.includes(P?.bids?.reference_quantity)) out.push('bids.quantities');
  const st = P?.metadata?.storage_severity;
  if (!st || ['onchain', 'content_addressed', 'mutable_host'].some((k) => !fin(st[k]))) out.push('metadata.storage_severity');
  return out;
}

// ── features ─────────────────────────────────────────────────────────────────

/** Order of two sales: time, then buyer, then price. */
const bySale = (a, b) => ms(a.t) - ms(b.t) || (String(a.buyer) < String(b.buyer) ? -1 : String(a.buyer) > String(b.buyer) ? 1 : a.price - b.price);

/**
 * Wash filters over executed trades. trades: [{ t, token_id, price, buyer, seller, venue, fee }].
 * A circular flow is a token that goes A → B and later B → A inside the window; both legs are flagged.
 * It is also a chain of at most circle_max_sales sales of one token, each by the previous buyer, that
 * brings the token back to its first seller; every leg is flagged. The next leg is that buyer's earliest
 * sale not before the purchase, so the order of the records does not matter.
 * Returns { kept, flagged: { filter: count }, flags: Map(trade index → [filters]) }.
 */
export function washFilter(trades, { reward_venues, zero_fee_min_price, circle_max_sales }) {
  const flags = new Map();
  const flag = (i, k) => { if (!flags.has(i)) flags.set(i, []); if (!flags.get(i).includes(k)) flags.get(i).push(k); };
  trades.forEach((tr, i) => {
    if (tr.buyer && tr.buyer === tr.seller) flag(i, 'self_trade');
    if (reward_venues.includes(tr.venue)) flag(i, 'reward_venue');
    if (tr.fee === 0 && tr.price >= zero_fee_min_price) flag(i, 'zero_fee');
  });
  const byToken = new Map();
  trades.forEach((tr, i) => { const k = tr.token_id; if (k == null) return; if (!byToken.has(k)) byToken.set(k, []); byToken.get(k).push(i); });
  for (const idx of byToken.values()) {
    idx.sort((a, b) => ms(trades[a].t) - ms(trades[b].t));
    for (let x = 0; x < idx.length; x++) for (let y = x + 1; y < idx.length; y++) {
      const a = trades[idx[x]], b = trades[idx[y]];
      if (a.seller === b.buyer && a.buyer === b.seller) { flag(idx[x], 'circular_flow'); flag(idx[y], 'circular_flow'); }
    }
    for (const first of idx) {
      const chain = [first];
      while (chain.length < circle_max_sales) {
        const last = trades[chain.at(-1)];
        if (!last.buyer || last.buyer === last.seller) break;
        const next = idx.filter((i) => !chain.includes(i) && trades[i].seller === last.buyer && trades[i].buyer !== trades[i].seller && ms(trades[i].t) >= ms(last.t))
          .reduce((best, i) => (best === null || bySale(trades[i], trades[best]) < 0 ? i : best), null);
        if (next === null) break;
        chain.push(next);
        if (trades[next].buyer === trades[first].seller) { chain.forEach((i) => flag(i, 'circular_flow')); break; }
      }
    }
  }
  const flagged = Object.fromEntries(WASH_FILTERS.map((k) => [k, [...flags.values()].filter((f) => f.includes(k)).length]));
  return { kept: trades.filter((_, i) => !flags.has(i)), flagged, flags };
}

/**
 * Collapse repeated records of the same sale (S05-060): the same transaction log
 * (tx_hash + log_index), or, without one, an identical (token, time, price,
 * buyer, seller, venue) record. Returns { unique, duplicates }.
 */
export function dedupeSales(trades) {
  const seen = new Set(), unique = [];
  let duplicates = 0;
  for (const tr of trades) {
    const key = tr.tx_hash ? `tx:${tr.tx_hash}:${tr.log_index ?? ''}`
      : `rec:${tr.token_id}|${tr.t}|${tr.price}|${tr.buyer}|${tr.seller}|${tr.venue}`;
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key); unique.push(tr);
  }
  return { unique, duplicates };
}

/** Sales summary of a trade list. */
export function salesSummary(trades, supply) {
  const prices = trades.map((t) => t.price);
  return {
    trades: trades.length, volume: prices.reduce((s, p) => s + p, 0), median_price: median(prices),
    tokens_traded: new Set(trades.map((t) => t.token_id)).size, supply_share_traded: supply > 0 ? new Set(trades.map((t) => t.token_id)).size / supply : null,
    last_sale: trades.length ? trades.map((t) => t.t).sort().at(-1) : null,
  };
}

/**
 * A bid on one token or on a trait is a token-level observation: it cannot absorb an arbitrary
 * item of the collection, so it never counts as collection depth (S05-056).
 */
export const isItemBid = (l) => l?.token_id != null || l?.trait != null || (l?.scope != null && l.scope !== 'collection');

/** Value obtainable selling q items into executable collection bids, best first. Bids: [{ price, quantity }]. */
export function bidDepth(levels, quantities) {
  // The same order seen twice (order_id) is one bid, not two.
  const ids = new Set();
  const once = (levels || []).filter((l) => { if (l?.order_id == null) return true; if (ids.has(l.order_id)) return false; ids.add(l.order_id); return true; });
  const lv = once.filter((l) => !isItemBid(l) && fin(l.price) && l.price > 0 && Number.isInteger(l.quantity) && l.quantity > 0).sort((a, b) => b.price - a.price);
  const total = lv.reduce((s, l) => s + l.quantity, 0);
  return quantities.map((q) => {
    if (q > total) return { quantity: q, state: 'insufficient_depth', fillable: total, value: null, avg_price: null };
    let left = q, value = 0;
    for (const l of lv) { const take = Math.min(left, l.quantity); value += take * l.price; left -= take; if (!left) break; }
    if (!fin(value)) return { quantity: q, state: 'not_computable', fillable: q, value: null, avg_price: null };
    return { quantity: q, state: 'assessed', fillable: q, value, avg_price: value / q };
  });
}

/**
 * Holder concentration with escrow, staking and bridge contracts excluded. An identical row
 * delivered twice counts once (#621). One holder reported with two counts, or as both excluded
 * and countable, is conflicting evidence and gives no share (owner decision 2026-12-23, #192).
 * Identifiers are compared exactly; address case is the collector's to normalize.
 */
export function holderConcentration(balances) {
  const seen = new Set();
  const rows = listOf(balances).filter((b) => { if (!b) return false; const k = stable(b); if (seen.has(k)) return false; seen.add(k); return true; });
  const byHolder = new Map(), conflicts = new Set(), repeats = new Set();
  for (const b of rows) {
    if (b.holder == null || !Number.isInteger(b.count) || b.count < 0) continue;
    const first = byHolder.get(b.holder);
    if (!first) byHolder.set(b.holder, b);
    else if (first.count !== b.count || EXCLUDED_HOLDER_KINDS.includes(first.kind) !== EXCLUDED_HOLDER_KINDS.includes(b.kind)) conflicts.add(b.holder);
    else repeats.add(b); // the same balance from a second source
  }
  if (conflicts.size) return { conflict: true, top_share: null, conflicting_holders: conflicts.size };
  const xs = rows.filter((b) => !repeats.has(b) && Number.isInteger(b.count) && b.count > 0 && !EXCLUDED_HOLDER_KINDS.includes(b.kind));
  const excluded = rows.filter((b) => !repeats.has(b) && EXCLUDED_HOLDER_KINDS.includes(b.kind)).reduce((s, b) => s + (b.count || 0), 0);
  const tot = xs.reduce((s, b) => s + b.count, 0);
  if (!tot) return null;
  // Shared library (#513). Counts are positive integers, so the sum is exact in any order.
  return { top_share: largestShare(xs.map((b) => b.count)), unique_holders: xs.length, items_counted: tot, items_excluded: excluded };
}

/** Floor provenance: per-source floors, with a 0 beside executed sales marked unavailable. Display only. */
export function floorView(observations, { has_sales, as_of, max_age_days }) {
  return listOf(observations).map((o) => {
    if (!dated(o) || !fin(o.floor)) return { source: o?.source ?? null, state: 'unavailable', floor: null, as_of: o?.as_of ?? null };
    if (ms(o.as_of) > ms(as_of)) return { source: o.source, state: 'unavailable', floor: null, as_of: o.as_of, reason: 'observed_after_evaluation_time' };
    if (o.floor === 0 && has_sales) return { source: o.source, state: 'unavailable', floor: null, as_of: o.as_of, reason: 'zero_floor_with_executed_sales' };
    if ((ms(as_of) - ms(o.as_of)) / DAY > max_age_days) return { source: o.source, state: 'stale', floor: o.floor, as_of: o.as_of, label: `${INDICATIVE_LABEL} ask floor (stale)` };
    return { source: o.source, state: 'assessed', floor: o.floor, as_of: o.as_of, label: `${INDICATIVE_LABEL} ask floor` };
  });
}

/** Holdings figure for a wallet view: count × an indicative collection figure, always labelled. */
export function holdingsFigure(count, indicative) {
  if (!Number.isInteger(count) || count < 0 || !fin(indicative)) return { value: null, label: `${INDICATIVE_LABEL}: not available`, statement: COLLECTION_STATEMENT };
  return { value: count * indicative, label: `${INDICATIVE_LABEL}: ${count} × collection figure`, statement: COLLECTION_STATEMENT };
}

// ── evaluation ───────────────────────────────────────────────────────────────

/** Review state of a collection's inclusion decision: recorded, or `unreviewed`. Never defaulted to confirmed. */
function reviewOf(d, as_of) {
  const r = d.review;
  // A review recorded after the evaluation time is not known yet (#621).
  if (!r || !r.state || !r.reviewed_at || Number.isNaN(ms(r.reviewed_at)) || ms(r.reviewed_at) > ms(as_of)) return { state: 'unreviewed', reviewed_at: null, reviewer_role: null };
  return { state: r.state, reviewed_at: r.reviewed_at, reviewer_role: r.reviewer_role ?? null };
}

function exclusion(d) {
  const id = d.identity || {};
  if (!d.collection_id || id.canonical !== true) return { reason: 'identity_unresolved', reason_code: 'subject_excluded' };
  if (id.lookalike_of) return { reason: 'spam_or_lookalike', reason_code: 'subject_excluded' };
  if (d.labels?.position_nft) return { reason: 'routed_to_derivative_model', reason_code: 'subject_model_mismatch' };
  if (!NFT_STANDARDS.includes(id.standard)) return { reason: 'not_a_collection', reason_code: 'subject_model_mismatch' };
  if (d.labels?.soulbound) return { reason: 'non_transferable', reason_code: 'subject_excluded' };
  return null;
}

/**
 * Evaluate one collection dossier into decide() dimensions (#178).
 * Returns { subject_id, scope, statement, subject_state, reason?, reason_code?, dimensions, factors, confidence_level, notes, not_applicable, display }.
 */
export function evaluateNftCollection(d, P, { as_of }) {
  const base = { subject_id: d.collection_id ?? null, scope: 'collection', statement: COLLECTION_STATEMENT, not_applicable: [...NOT_APPLICABLE] };
  const ex = exclusion(d);
  // An exclusion keeps its review state, so a listed exclusion shows whether a person confirmed it.
  if (ex) return { ...base, subject_state: 'excluded', ...ex, review: reviewOf(d, as_of), dimensions: [], factors: {}, notes: [] };
  const unset = unsetThresholds(P);
  if (unset.length) return { ...base, subject_state: 'withheld', reason: 'class_model_not_ready', reason_code: 'class_model_not_ready', unset, dimensions: [], factors: {}, notes: [] };

  const t = ms(as_of);
  const age = (f) => (t - ms(f.as_of)) / DAY;
  // Point in time (#621): an observation dated after the evaluation time is not known yet and is read as absent.
  const known = (f) => dated(f) && ms(f.as_of) <= t;
  const notes = [];
  let lower = 0;
  const dims = [];
  const factors = {};
  const push = (key, state, severity, extra = {}) => {
    factors[key] = { state, ...extra };
    const dstate = state === 'observed_none' ? 'assessed' : state === 'wash_sensitive' ? 'insufficient' : state;
    dims.push({ key, state: dstate, as_of: extra.as_of || as_of, ...(dstate === 'assessed' ? { severity: clamp(severity) } : {}), ...(state === 'conflicting' ? { conflict: true } : {}) });
  };

  // 1. Sales, raw and filtered.
  const S = known(d.sales) ? d.sales : null;
  const deduped = S && Array.isArray(S.trades) ? dedupeSales(S.trades.filter((x) => x && typeof x === 'object')) : null;
  const inWindow = deduped ? deduped.unique.filter((x) => x && fin(x.price) && x.price > 0 && !Number.isNaN(ms(x.t)) && t - ms(x.t) <= P.window.days * DAY && ms(x.t) <= t) : null;
  let filtered = null;
  if (!S || !inWindow || !Number.isInteger(d.supply) || d.supply <= 0) push('sales_activity', 'insufficient', null, { reason: 'executed_sales_unavailable' });
  else if (!Number.isInteger(S.lifetime_trades) || S.lifetime_trades < P.activity.min_trades) {
    // Never meaningfully traded: below the activity minimum. A collection with history but no
    // sale in the window is dormant, not inactive, and is assessed below as observed_none.
    return { ...base, subject_state: 'excluded', reason: 'inactive_below_minimum', reason_code: 'subject_excluded', dimensions: [], factors: {}, notes };
  } else if (age(S) > P.sales.max_age_days) push('sales_activity', 'stale', null, { reason: 'sales_stale', as_of: S.as_of });
  else if (S.cross_check && known(S.cross_check) && fin(S.cross_check.trade_count) && inWindow.length > 0 &&
    Math.abs(S.cross_check.trade_count - inWindow.length) / inWindow.length > P.sales.max_source_disagreement) {
    push('sales_activity', 'conflicting', null, { reason: 'sales_sources_disagree', counts: { [S.source]: inWindow.length, [S.cross_check.source]: S.cross_check.trade_count } });
  } else {
    const w = washFilter(inWindow, P.wash);
    const raw = salesSummary(inWindow, d.supply);
    filtered = salesSummary(w.kept, d.supply);
    const gap = raw.volume > 0 ? 1 - filtered.volume / raw.volume : 0;
    // Each series keeps its own provenance (S05-033 of the queue): the raw series is the source's
    // de-duplicated records; the filtered one is derived from it by named filters and parameters.
    raw.provenance = { kind: 'source_records', source: S.source, as_of: S.as_of, records: inWindow.length, duplicate_records_removed: deduped.duplicates };
    filtered.provenance = { kind: 'derived', derived_from: 'raw', filters: [...WASH_FILTERS],
      parameters: { reward_venues: [...P.wash.reward_venues], zero_fee_min_price: P.wash.zero_fee_min_price, circle_max_sales: P.wash.circle_max_sales }, removed: inWindow.length - w.kept.length };
    const wash = { raw, filtered, gap, flagged: w.flagged, duplicate_records_removed: deduped.duplicates };
    // A second source that was supplied but cannot be read has not agreed with anything.
    if (S.cross_check != null && !(known(S.cross_check) && fin(S.cross_check.trade_count))) { lower++; notes.push('sales_cross_check_unreadable'); }
    if (!inWindow.length) {
      push('sales_activity', 'observed_none', P.sales.no_sales_severity, { ...wash, statement: `No executed sale recorded in the ${P.window.days}-day window to ${as_of.slice(0, 10)}.`, as_of: S.as_of, source: S.source });
    } else if (gap > P.wash.withhold_gap) {
      push('sales_activity', 'wash_sensitive', null, { ...wash, reason: 'wash_sensitive', as_of: S.as_of, source: S.source });
    } else {
      if (gap > P.wash.lower_confidence_gap) { lower++; notes.push('wash_gap_lowers_confidence'); }
      if (!filtered.trades) {
        push('sales_activity', 'observed_none', P.sales.no_sales_severity, { ...wash, statement: `No executed sale left after wash filtering in the ${P.window.days}-day window to ${as_of.slice(0, 10)}.`, as_of: S.as_of, source: S.source });
      } else {
        const shareSev = Math.max(0, 1 - filtered.supply_share_traded / P.sales.healthy_supply_share) * 100;
        const sinceSev = (t - ms(filtered.last_sale)) / DAY > P.sales.max_days_since_sale ? P.sales.stale_sale_severity : 0;
        push('sales_activity', 'assessed', Math.max(shareSev, sinceSev), { ...wash, as_of: S.as_of, source: S.source });
      }
    }
  }

  // 2. Ownership concentration (escrow, staking and bridge contracts excluded).
  const H = known(d.holders) ? d.holders : null;
  const conc = H && holderConcentration(H.balances);
  if (!H || !conc) push('ownership_concentration', 'insufficient', null, { reason: 'holder_distribution_unavailable' });
  else if (age(H) > P.concentration.max_age_days) push('ownership_concentration', 'stale', null, { reason: 'holders_stale', as_of: H.as_of });
  // A holder whose count cannot be read may be the largest one.
  else if (incompleteRecords(H.balances, (b) => b.holder != null && Number.isInteger(b.count) && b.count >= 0)) push('ownership_concentration', 'insufficient', null, { reason: 'holder_record_incomplete', as_of: H.as_of });
  else if (conc.conflict) push('ownership_concentration', 'conflicting', null, { reason: 'holder_counts_disagree', conflicting_holders: conc.conflicting_holders, as_of: H.as_of });
  else {
    // S05-059: holder data that does not cover the supply, or is a sample, cannot show the true top holder.
    // Severity uses the upper bound (every unseen item held by one holder); confidence is lowered.
    const seen = conc.items_counted + conc.items_excluded;
    const unseen = Number.isInteger(d.supply) && d.supply > seen ? d.supply - seen : 0;
    const coverage = Number.isInteger(d.supply) && d.supply > 0 ? Math.min(1, seen / d.supply) : null;
    const sampled = H.method === 'sample' || H.complete === false;
    const upper = unseen ? Math.max(conc.top_share * conc.items_counted, unseen) / (conc.items_counted + unseen) : conc.top_share;
    if (coverage === null || coverage < 1) { lower++; notes.push('holder_coverage_partial'); }
    if (sampled) { lower++; notes.push('holder_sample_not_census'); }
    push('ownership_concentration', 'assessed', upper / P.concentration.full_severity_top_share * 100,
      { ...conc, top_share_upper_bound: Math.round(upper * 1e6) / 1e6, supply_coverage: coverage === null ? null : Math.round(coverage * 1e6) / 1e6, items_unseen: unseen, sampled, as_of: H.as_of, source: H.source });
  }

  // 3. Executable bid depth at ≥ 3 quantities. The ask floor is never a bid.
  const B = known(d.bids) ? d.bids : null;
  if (!B || !Array.isArray(B.levels)) push('bid_depth', 'insufficient', null, { reason: 'bids_unavailable' });
  else if (age(B) > P.bids.max_age_days) push('bid_depth', 'stale', null, { reason: 'bids_stale', as_of: B.as_of });
  // A collection bid with no price or size leaves the depth unknown; it is not a missing bid.
  else if (incompleteRecords(B.levels, (l) => isItemBid(l) || (nonNegative(l.price) && Number.isInteger(l.quantity) && l.quantity >= 0))) push('bid_depth', 'insufficient', null, { reason: 'bid_record_incomplete', as_of: B.as_of });
  else {
    const depth = bidDepth(B.levels, P.bids.quantities);
    // S05-058: every depth estimate states its size (quantity rows), its age and how the book was observed.
    const method = BID_METHODS.includes(B.method) ? B.method : null;
    if (!method) { lower++; notes.push('bid_depth_method_unstated'); }
    const obsMeta = { method, observed_at: B.as_of, age_seconds: Math.round((ms(as_of) - ms(B.as_of)) / 1000), item_bids_excluded: B.levels.filter(isItemBid).length };
    if (!depth.some((x) => x.fillable > 0)) push('bid_depth', 'observed_none', P.bids.no_bids_severity, { depth, ...obsMeta, statement: `No executable bid recorded as of ${B.as_of.slice(0, 10)}.`, as_of: B.as_of, source: B.source });
    else {
      const ref = depth.find((x) => x.quantity === P.bids.reference_quantity);
      const anchor = filtered?.median_price;
      if (ref.state === 'not_computable') push('bid_depth', 'insufficient', null, { depth, ...obsMeta, reason: 'bid_value_not_computable', as_of: B.as_of, source: B.source });
      else if (ref.state !== 'assessed') push('bid_depth', 'assessed', 100, { depth, ...obsMeta, reference: ref, as_of: B.as_of, source: B.source });
      else if (!fin(anchor) || anchor <= 0) push('bid_depth', 'insufficient', null, { depth, ...obsMeta, reason: 'no_filtered_sale_to_compare', as_of: B.as_of, source: B.source });
      else push('bid_depth', 'assessed', Math.max(0, 1 - ref.avg_price / anchor) / P.bids.full_severity_discount * 100, { depth, ...obsMeta, reference: ref, discount_to_filtered_median: 1 - ref.avg_price / anchor, as_of: B.as_of, source: B.source });
    }
  }

  // 4. Metadata mutability and contract control facets.
  const M = known(d.metadata) ? d.metadata : null;
  const storageSev = M && P.metadata.storage_severity[M.storage];
  if (!M || !fin(storageSev) || !['none', 'eoa', 'multisig', 'timelock'].includes(M.controller)) push('metadata_mutability', 'insufficient', null, { reason: 'metadata_control_unknown' });
  else if (age(M) > P.metadata.max_age_days) push('metadata_mutability', 'stale', null, { reason: 'metadata_stale', as_of: M.as_of });
  else {
    const controlled = M.storage === 'mutable_host' && M.controller !== 'none' ? P.metadata.controlled_mutable_severity : 0;
    const eoaUpgrade = M.upgradeable && M.controller === 'eoa' ? P.metadata.eoa_upgrade_severity : 0;
    if (typeof M.upgradeable !== 'boolean') { lower++; notes.push('upgrade_control_unstated'); }
    push('metadata_mutability', 'assessed', Math.max(storageSev, controlled, eoaUpgrade), { storage: M.storage, controller: M.controller, upgradeable: !!M.upgradeable, reveal_pending: !!M.reveal_pending, as_of: M.as_of, source: M.source });
  }

  // Marketplace verification is one source's opinion, recorded, never identity.
  const verified = listOf(d.identity.verified_by).filter(Boolean).map((v) => ({ source: v.source, verified: !!v.verified, kind: 'source_opinion' }));
  const display = {
    floors: floorView(d.floor_observations, { has_sales: !!(inWindow && inWindow.length), as_of, max_age_days: P.floor.max_age_days }),
    marketplace_verification: verified,
  };
  return { ...base, subject_state: 'assessable', dimensions: dims, factors, notes, confidence_level: LEVELS[Math.max(0, 2 - lower)], display };
}

/** decide() input for an assessable collection; null otherwise. */
export function toDecideInput(ev, { as_of, gate_passed, model_state, coverage, sources, history_days }) {
  if (ev.subject_state !== 'assessable') return null;
  return {
    now: as_of, subject: { type: 'asset', class: 'nft_collection', excluded_by: null },
    model: { subject_types: ['asset'], classes: ['nft_collection'], gate_passed, state: model_state },
    override: null, coverage, sources, history_days, dimensions: ev.dimensions,
  };
}
