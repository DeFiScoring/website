/* Historical membership and rank stability against supply revisions
 * (Assurance X8, #828). Offline, synthetic cohort.
 *
 * The cohort's membership comes from a dated inclusion policy. Supply records
 * are versioned by known_at. An as-published reconstruction uses only
 * records known by the publication time (#587: publication cutoff for
 * addressed reads), so a later correction cannot change it.
 *
 * An unknown circulating amount gets no rank. A migration maps an old
 * representation to the new one, so it is counted once, and a retired
 * member stays historically visible. Informational capitalisation rankings
 * are not a financial benchmark; publishing an index is a separate decision.
 */
import { sha256 } from './walk-forward.mjs';

export const RANK_STABILITY_VERSION = '0.3.0';
const ms = (t) => Date.parse(t);

/**
 * cohort: { policy_version, members: [{ id, listed_from, delisted_at?, migrated_to?, migrated_at? }],
 *           prices: { [id]: { [date]: number } }, supply: [{ id, date, kind, amount, known_at }] }
 */
export function membershipAt(cohort, date) {
  const t = ms(date);
  return cohort.members.map((m) => {
    const listed = ms(m.listed_from) <= t;
    const delisted = m.delisted_at && ms(m.delisted_at) <= t;
    const migrated = m.migrated_to && m.migrated_at && ms(m.migrated_at) <= t;
    let state = !listed ? 'not_yet_listed' : delisted ? 'retired' : migrated ? 'migrated' : 'member';
    return { id: m.id, state, migrated_to: migrated ? m.migrated_to : null };
  });
}

function supplyAt(cohort, id, date, { kind, published_at }) {
  const recs = cohort.supply.filter((s) => s.id === id && s.kind === kind && s.date === date && (!published_at || ms(s.known_at) <= ms(published_at)))
    .sort((a, b) => ms(a.known_at) - ms(b.known_at));
  if (!recs.length) return null;
  // Two amounts that became known at the same time: neither is chosen by the order they are listed in.
  const last = recs[recs.length - 1], tied = recs.filter((r) => ms(r.known_at) === ms(last.known_at));
  return tied.every((r) => Object.is(r.amount, last.amount)) ? last.amount : null;
}

/** Ranking at a date. Equal caps get distinct ranks, id ascending (the #165 tie policy). */
export function rankAt(cohort, date, { supply_kind = 'circulating', published_at = null, price_date = null } = {}) {
  const mem = membershipAt(cohort, date);
  const rows = [], unrankable = [], history = [];
  for (const m of mem) {
    if (m.state === 'retired' || m.state === 'migrated') { history.push(m); continue; } // visible, not double counted
    if (m.state !== 'member') continue;
    const price = cohort.prices[m.id]?.[price_date ?? date];
    const sup = supplyAt(cohort, m.id, date, { kind: supply_kind, published_at });
    if (sup == null || price == null) { unrankable.push({ id: m.id, reason: sup == null ? 'supply_unknown' : 'price_unknown' }); continue; }
    // NaN, negative or non-numeric inputs are unknown, never a rank; caps are
    // compared at 15 significant digits so float noise cannot break a tie
    // (DFS-20261218-S02).
    const good = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
    if (!good(sup) || !good(price)) { unrankable.push({ id: m.id, reason: !good(sup) ? 'supply_invalid' : 'price_invalid' }); continue; }
    rows.push({ id: m.id, cap: Number((price * sup).toPrecision(15)) });
  }
  rows.sort((a, b) => b.cap - a.cap || (a.id < b.id ? -1 : 1));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { date, supply_kind, published_at, ranked: rows, unrankable, history, label: 'informational_capitalisation_ranking' };
}

/**
 * Rank reversals, turnover (top-k membership change) and unrankable share
 * between two rankings. A reversal compares caps, not ranks: the id order of
 * two equal caps is a convention, so leaving a tie reverses nothing.
 */
export function stability(a, b, { top_k = 3 } = {}) {
  const ra = new Map(a.ranked.map((r) => [r.id, r.cap])), rb = new Map(b.ranked.map((r) => [r.id, r.cap]));
  const common = [...ra.keys()].filter((k) => rb.has(k));
  let reversals = 0;
  for (let i = 0; i < common.length; i++) for (let j = i + 1; j < common.length; j++) {
    const x = common[i], y = common[j];
    if (Math.sign(ra.get(x) - ra.get(y)) * Math.sign(rb.get(x) - rb.get(y)) < 0) reversals++;
  }
  const topA = new Set(a.ranked.filter((r) => r.rank <= top_k).map((r) => r.id)), topB = new Set(b.ranked.filter((r) => r.rank <= top_k).map((r) => r.id));
  const turnover = [...topB].filter((x) => !topA.has(x)).length;
  const total = (r) => r.ranked.length + r.unrankable.length;
  return { reversals, turnover, unrankable_share: [a.unrankable.length / total(a), b.unrankable.length / total(b)] };
}

/**
 * Sensitivity matrix over supply choices and rebalance cutoffs. Prices are
 * held fixed at `price_date`, so differences come from supply alone. Every
 * pair of choices is compared, not only each with the first. A reversal, or an
 * asset that has a rank under one choice and none under another, makes the
 * order unstable, and an abstention or methodology decision is recorded.
 */
export function sensitivityMatrix(cohort, { supply_kinds, cutoffs, price_date, published_at = null }) {
  const cells = [];
  for (const k of supply_kinds) for (const c of cutoffs) cells.push({ supply_kind: k, cutoff: c, ranking: rankAt(cohort, c, { supply_kind: k, price_date, published_at }) });
  const base = cells[0].ranking;
  const comps = cells.slice(1).map((cell) => ({ supply_kind: cell.supply_kind, cutoff: cell.cutoff, ...stability(base, cell.ranking) }));
  const reversed = cells.some((a, i) => cells.slice(i + 1).some((b) => stability(a.ranking, b.ranking).reversals > 0));
  const ranked = new Set(cells.flatMap((c) => c.ranking.ranked.map((r) => r.id)));
  const sometimes = [...new Set(cells.flatMap((c) => c.ranking.unrankable.map((u) => u.id)))].filter((id) => ranked.has(id)).sort();
  const decision = reversed || sometimes.length
    ? { state: 'abstain_from_ordering', reason: reversed ? 'order_unstable_across_plausible_choices' : 'rank_missing_under_some_choices', ...(sometimes.length ? { not_always_ranked: sometimes } : {}), methodology_review: 'blocked_for_owner' }
    : { state: 'order_stable' };
  return { cells: cells.map((c) => ({ supply_kind: c.supply_kind, cutoff: c.cutoff, order: c.ranking.ranked.map((r) => r.id), unrankable: c.ranking.unrankable.map((u) => u.id) })),
    comparisons: comps, decision, financial_index: 'separate_decision_not_taken', matrix_hash: sha256(comps) };
}
