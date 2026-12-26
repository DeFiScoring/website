// Morpho Blue positions from the market's events alone (#795, pilot #712).
//
// A second way to the same positions. morpho-lookthrough.js computes them from
// actions; this module only adds up what the contract says it moved. It uses no
// share math, rate, price or incentive, and shares no code with the other. Where
// the two disagree, one of them is wrong and nothing may be published.
//
// Input: one market's decoded events, each with its place on the chain
// { block, log } and the contract's own field names. Amounts are decimal
// strings. A repeated identical event counts once. Two different events at one
// place, an event this module does not know, or totals that do not add up
// withhold the result. A missing event that leaves the sums intact cannot be seen
// here (a fee recipient changed without its event, say): completeness of the
// range is the follower's to prove.

const FIELDS = {
  AccrueInterest: ["interest", "feeShares"], Supply: ["onBehalf", "assets", "shares"], Withdraw: ["onBehalf", "assets", "shares"],
  Borrow: ["onBehalf", "assets", "shares"], Repay: ["onBehalf", "assets", "shares"],
  SupplyCollateral: ["onBehalf", "assets"], WithdrawCollateral: ["onBehalf", "assets"],
  Liquidate: ["borrower", "repaidAssets", "repaidShares", "seizedAssets", "badDebtAssets", "badDebtShares"],
};
const NAMES = new Set(["onBehalf", "borrower"]);
const withheld = (reason, extra = {}) => ({ withheld: true, reason, ...extra });

/** `feeRecipient`: who receives fee shares over this range; needed once a fee is minted. */
export function positionsFromEvents(events, { feeRecipient = null } = {}) {
  const seen = new Map();
  for (const e of events) {
    if (!Number.isSafeInteger(e?.block) || !Number.isSafeInteger(e?.log) || e.block < 0 || e.log < 0) return withheld("event_without_place");
    const fields = Object.hasOwn(FIELDS, e.event) ? FIELDS[e.event] : null;
    if (!fields) return withheld("unknown_event", { event: String(e.event) });
    const wrong = fields.find((f) => (NAMES.has(f) ? typeof e[f] !== "string" || !e[f] : !/^\d+$/.test(e[f] ?? "")));
    if (wrong) return withheld("malformed_event", { event: e.event, field: wrong });
    const at = `${e.block}:${e.log}`, same = JSON.stringify([e.event, ...fields.map((f) => e[f])]);
    if (seen.has(at) && seen.get(at).same !== same) return withheld("conflicting_events", { at });
    seen.set(at, { e, same });
  }
  const list = [...seen.values()].map((x) => x.e).sort((a, b) => a.block - b.block || a.log - b.log);
  const T = { supply_assets: 0n, supply_shares: 0n, borrow_assets: 0n, borrow_shares: 0n }, P = new Map();
  const of = (who) => { if (!P.has(who)) P.set(who, { supply_shares: 0n, borrow_shares: 0n, collateral: 0n }); return P.get(who); };
  for (const e of list) {
    const v = (f) => BigInt(e[f]), at = `${e.block}:${e.log}`;
    if (e.event === "AccrueInterest") {
      T.supply_assets += v("interest"); T.borrow_assets += v("interest");
      if (v("feeShares") > 0n) {
        if (!feeRecipient) return withheld("unknown_fee_recipient", { at });
        of(feeRecipient).supply_shares += v("feeShares"); T.supply_shares += v("feeShares");
      }
    } else if (e.event === "Liquidate") {
      const p = of(e.borrower), s = v("repaidShares") + v("badDebtShares");
      p.borrow_shares -= s; T.borrow_shares -= s; p.collateral -= v("seizedAssets");
      T.borrow_assets = floor(T.borrow_assets - v("repaidAssets")) - v("badDebtAssets");
      T.supply_assets -= v("badDebtAssets");
    } else {
      const p = of(e.onBehalf), sign = /^(Supply|Borrow)/.test(e.event) ? 1n : -1n;
      if (e.event.endsWith("Collateral")) p.collateral += sign * v("assets");
      else {
        const side = e.event === "Borrow" || e.event === "Repay" ? "borrow" : "supply";
        p[`${side}_shares`] += sign * v("shares"); T[`${side}_shares`] += sign * v("shares"); T[`${side}_assets`] += sign * v("assets");
        if (e.event === "Repay") T.borrow_assets = floor(T.borrow_assets);
      }
    }
    const who = e.borrower ?? e.onBehalf, p = who ? P.get(who) : null;
    if ([...Object.values(T), ...(p ? Object.values(p) : [])].some((x) => x < 0n) || T.borrow_assets > T.supply_assets) return withheld("events_do_not_add_up", { at });
  }
  const str = (o) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, x.toString()]));
  return { events: list.length, totals: str(T), positions: Object.fromEntries([...P].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, p]) => [k, str(p)])) };
}
// Shares are rounded up into assets, so a last repayment can exceed the total by a unit; the contract stops at zero.
const floor = (x) => (x === -1n ? 0n : x);

/**
 * Compare the two. `market` is a morpho-lookthrough market; returns
 * { agrees, differences: [{ where, computed, from_events }] }.
 */
export function comparePositions(market, folded) {
  if (market?.withheld || folded?.withheld) return { agrees: false, reason: market?.withheld ? market.reason : folded.reason, differences: [] };
  const differences = [], cmp = (where, a, b) => { if (String(a) !== String(b)) differences.push({ where, computed: String(a), from_events: String(b) }); };
  for (const [k, c] of [["supply_assets", "supplyAssets"], ["supply_shares", "supplyShares"], ["borrow_assets", "borrowAssets"], ["borrow_shares", "borrowShares"]]) cmp(`market.${k}`, market[c], folded.totals[k]);
  for (const who of [...new Set([...Object.keys(market.positions), ...Object.keys(folded.positions)])].sort()) {
    const a = market.positions[who], b = folded.positions[who];
    for (const [k, c] of [["supply_shares", "supplyShares"], ["borrow_shares", "borrowShares"], ["collateral", "collateral"]]) cmp(`${who}.${k}`, a?.[c] ?? 0n, b?.[k] ?? "0");
  }
  return { agrees: differences.length === 0, differences };
}
