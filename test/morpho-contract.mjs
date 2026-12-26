/* #795: the Morpho model and the event reader against Morpho Blue v1.0.0 itself.
 *
 * test/fixtures/lending-pilot/morpho-solidity-vectors.json holds what the real
 * contract did with seeded synthetic actions in a local EVM: results, refusals,
 * totals, positions and events (scripts/oracle/morpho-solidity-vectors.mjs).
 * Here the model repeats each action, and the event reader adds up the events.
 * Offline.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/morpho-contract.mjs
 */
import fs from "node:fs";
import * as MO from "../worker/lib/lending/morpho-lookthrough.js";
import { positionsFromEvents, comparePositions } from "../worker/lib/lending/morpho-events.js";

let pass = 0, total = 0;
function check(name, cond, detail) {
  total++; if (cond) pass++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8");
const V = JSON.parse(read("./fixtures/lending-pilot/morpho-solidity-vectors.json"));
const steps = V.scenarios.flatMap((s) => s.steps);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const attempt = (fn) => { try { return { r: fn() }; } catch (e) { return { e: e.message }; } };
const open = (s, over = {}) => {
  const params = { loan_token: "fixture:loan", collateral_token: "fixture:collateral", oracle: "fixture:oracle", irm: "fixture:irm", lltv: s.lltv };
  return MO.openMarket({ id: MO.marketId(params), params, created_at: 0, rate_per_second_wad: s.rate, fee_wad: s.fee, fee_recipient: "treasury", ...over });
};
const totals = (m) => [m.supplyAssets, m.supplyShares, m.borrowAssets, m.borrowShares].map(String);
const held = (m, w) => { const p = m.positions[w]; return p ? [p.supplyShares, p.borrowShares, p.collateral].map(String) : ["0", "0", "0"]; };
const action = (x) => ({ kind: x.kind, who: x.who, t: x.t, price: x.price, assets: x.assets, shares: x.shares });
const WHY = { "insufficient collateral": ["insufficient_collateral"], "insufficient liquidity": ["insufficient_liquidity"], "inconsistent input": ["inconsistent_input"], "zero assets": ["inconsistent_input"], "position is healthy": ["healthy_position"],
  panic: ["insufficient_shares", "repay_exceeds_debt", "insufficient_collateral_balance"] };
const OUT = { supply: ["assets", "shares"], withdraw: ["assets", "shares"], borrow: ["assets", "shares"], repay: ["assets", "shares"], liquidate: ["seized", "repaid"], supply_collateral: [], withdraw_collateral: [] };

/* ---- the vectors cover what they are for ---- */
{
  const n = (f) => steps.filter(f).length, ok = (k) => n((x) => x.kind === k && !x.refused);
  check("the vectors name the contract version, and hold every action both accepted and refused where it can be", V.contract === "morpho-org/morpho-blue@v1.0.0" && V.synthetic === true
    && Object.keys(OUT).every((k) => ok(k) >= 20) && ["withdraw", "borrow", "repay", "withdraw_collateral", "liquidate"].every((k) => n((x) => x.kind === k && x.refused) >= 10), Object.keys(OUT).map((k) => [k, ok(k)]));
  const bad = n((x) => x.events?.some((e) => e.event === "Liquidate" && e.badDebtShares !== "0")), fees = n((x) => x.events?.some((e) => e.event === "AccrueInterest" && e.feeShares !== "0"));
  check("…with bad debt, protocol fees, dust and amounts given in shares", bad >= 8 && fees >= 50 && n((x) => !x.refused && x.shares) >= 40 && n((x) => !x.refused && (x.assets ?? x.shares).length === 1) >= 10, { bad, fees });
}

/* ---- the model against the contract ---- */
const finals = [];
{
  const wrong = { result: [], refusal: [], state: [], final: [] };
  for (const s of V.scenarios) {
    const m = open(s);
    for (const [i, x] of s.steps.entries()) {
      const at = `${s.seed}/${i} ${x.kind}`, got = attempt(() => MO.act(m, action(x)));
      if (x.refused) { if (!got.e || !WHY[x.refused]?.includes(got.e)) wrong.refusal.push([at, x.refused, got.e ?? "accepted"]); }
      else if (got.e || !same(OUT[x.kind].map((k) => String(got.r[k])), x.out ?? [])) wrong.result.push([at, x.out, got.e ?? OUT[x.kind].map((k) => String(got.r[k]))]);
      if (!same(totals(m), x.market) || !same(held(m, x.who), x.position)) wrong.state.push([at, x.market, totals(m)]);
    }
    if (!Object.entries(s.final).every(([w, p]) => same(held(m, w), p))) wrong.final.push(s.seed);
    finals.push(m);
  }
  check(`every accepted action moves the same amounts as the contract (${steps.filter((x) => !x.refused).length})`, !wrong.result.length, wrong.result.slice(0, 4));
  check(`every refused action is refused for the same reason (${steps.filter((x) => x.refused).length})`, !wrong.refusal.length, wrong.refusal.slice(0, 6));
  check("after every action the market totals and the position are equal to the unit; a refusal changes nothing", !wrong.state.length, wrong.state.slice(0, 4));
  check("at the end every position is equal, the fee recipient's too", !wrong.final.length, wrong.final);
}

/* ---- positions from events only ---- */
const eventsOf = (s) => s.steps.flatMap((x, i) => (x.events ?? []).map((e, log) => ({ block: i, log, ...e })));
const fold = (s, ev = eventsOf(s)) => positionsFromEvents(ev, { feeRecipient: "treasury" });
{
  const bad = V.scenarios.filter((s) => { const f = fold(s); return f.withheld || !same(Object.values(f.totals), s.steps.at(-1).market) || !Object.entries(s.final).every(([w, p]) => same(Object.values(f.positions[w] ?? { a: "0", b: "0", c: "0" }), p)); });
  check("adding up the contract's events gives the contract's totals and positions, in every scenario", !bad.length, bad.map((s) => s.seed));
  const cmp = V.scenarios.map((s, i) => comparePositions(finals[i], fold(s)));
  check("the model and the event reader agree on every position", cmp.every((c) => c.agrees), cmp.find((c) => !c.agrees));
  check("the two share no code: the event reader imports nothing", !/^\s*import\b/m.test(read("../worker/lib/lending/morpho-events.js")));

  const i = V.scenarios.findIndex((s) => s.fee !== "0"), s = V.scenarios[i], ev = eventsOf(s), want = JSON.stringify(fold(s));
  check("delivered twice or out of order: the same positions", JSON.stringify(fold(s, [...ev, ...ev].reverse())) === want);
  const k = ev.findIndex((e) => e.event === "Supply"), edit = (o, at = k) => ev.map((e, j) => (j === at ? { ...e, ...o } : e));
  const why = (list, o) => positionsFromEvents(list, { feeRecipient: "treasury", ...o }).reason;
  check("two different events at one place: withheld", why([...ev, { ...ev[k], assets: "1" }]) === "conflicting_events");
  check("an unknown event, an inherited name, a missing amount and a missing place: withheld", why(edit({ event: "SetFee" })) === "unknown_event" && why(edit({ event: "constructor" })) === "unknown_event"
    && why(edit({ shares: undefined })) === "malformed_event" && why(edit({ assets: "-5" })) === "malformed_event" && why(edit({ block: undefined })) === "event_without_place");
  const paid = V.scenarios.map(eventsOf).find((x) => x.some((e) => e.event === "AccrueInterest" && e.feeShares !== "0"));
  check("fee shares without a known recipient: withheld", why(paid, { feeRecipient: null }) === "unknown_fee_recipient");
  check("the first supply is missing: withheld, or it no longer agrees with the model", V.scenarios.every((x, j) => { const f = fold(x, eventsOf(x).filter((e, n, all) => n !== all.findIndex((y) => y.event === "Supply"))); return f.withheld || !comparePositions(finals[j], f).agrees; }));
  const off = comparePositions(finals[i], fold(s, edit({ assets: String(BigInt(ev[k].assets) + 1n) })));
  check("one unit more in one event: the comparison names what differs", !off.agrees && same(off.differences.map((d) => d.where), ["market.supply_assets"]), off);
  check("a withheld side never agrees", comparePositions({ withheld: true, reason: "x" }, fold(s)).reason === "x" && comparePositions(finals[i], { withheld: true, reason: "y" }).agrees === false);
}

/* ---- limits ---- */
{
  const s = V.scenarios[0], fresh = () => { const m = open(s); MO.act(m, { kind: "supply", who: "a", t: 0, assets: "1000000" }); MO.act(m, { kind: "supply_collateral", who: "b", t: 0, assets: "1000" }); return m; };
  check("a fee above 25%, below zero or without a recipient: the market is withheld", [{ fee_wad: String(MO.MAX_FEE + 1n) }, { fee_wad: "-1" }, { fee_wad: "1", fee_recipient: undefined }].every((o) => open(s, o).reason === "unsupported_market_fee") && !open(s, { fee_wad: String(MO.MAX_FEE) }).withheld);
  check("a borrow without a price says that health was not checked", MO.act(fresh(), { kind: "borrow", who: "b", t: 0, assets: "10" }).health_checked === false);
  check("a liquidation without a price, or with a price of 0, is refused", attempt(() => MO.act(fresh(), { kind: "liquidate", who: "b", t: 0, assets: "1" })).e === "missing_quote" && attempt(() => MO.act(fresh(), { kind: "liquidate", who: "b", t: 0, assets: "1", price: "0" })).e === "invalid_quote");
  // States the seeded actions rarely reach: shares worth so little that the debt rounds up past the total.
  const tight = (o) => { const m = fresh(); Object.assign(m, { borrowAssets: 10n, borrowShares: 10n ** 9n }); m.positions.b.borrowShares = 10n ** 9n; const r = MO.act(m, { kind: "liquidate", who: "b", t: 0, ...o }); return { r, m }; };
  const all = tight({ shares: String(10n ** 9n), price: String(2n * 10n ** 34n) }), some = tight({ assets: "1000", price: String(5n * 10n ** 33n) });
  check("a last repayment that rounds past the total leaves 0, not -1", all.r.repaid === 11n && all.m.borrowAssets === 0n && all.m.borrowShares === 0n, all.r.repaid.toString());
  check("bad debt that rounds past the total is capped at it, and suppliers lose that much", some.r.bad_debt_shares > 0n && some.m.borrowAssets === 0n && some.r.bad_debt === 10n - some.r.repaid && some.m.supplyAssets === 1000000n - some.r.bad_debt, String(some.r.bad_debt));
  const ev = (event, onBehalf, assets, log) => ({ block: 1, log, event, onBehalf, assets, shares: "5" });
  check("events that lend out more than was supplied: withheld", positionsFromEvents([ev("Supply", "a", "10", 0), ev("Borrow", "b", "11", 1)]).reason === "events_do_not_add_up" && !positionsFromEvents([ev("Supply", "a", "10", 0), ev("Borrow", "b", "10", 1)]).withheld);
  check("the incentive: 1.15 at most, and 1.0437… at an LLTV of 86%", MO.liquidationIncentive(385000000000000000n) === 1150000000000000000n && MO.liquidationIncentive(860000000000000000n) === 1043841336116910229n);
}

console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
