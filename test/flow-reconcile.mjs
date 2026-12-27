// #849 transfer and route reconciliation. Synthetic movements only.
import * as F from "../worker/lib/flow-reconcile.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const W1 = "0x00000000000000000000000000000000000000a1", W2 = "0x00000000000000000000000000000000000000a2";
const EXT = "0x00000000000000000000000000000000000000e0", P1 = "0x00000000000000000000000000000000000000f1", P2 = "0x00000000000000000000000000000000000000f2", ROUTER = "0x00000000000000000000000000000000000000f0";
const members = new Set([W1, W2]);
let n = 0;
const mv = (o) => ({ chain: "eip155:1", tx_hash: o.tx_hash ?? `0xt${++n}`, event_index: o.event_index ?? 0, kind: "transfer", asset_id: "ast_usdc", ...o });

console.log("wallet boundary");
{
  const r = F.reconcile({ members, movements: [mv({ from: W1, to: W2, amount: "300" }), mv({ from: W1, to: EXT, amount: "50" })] });
  check("member→member is internal: no contribution, no realized return", r.internal.length === 1 && r.contributions.length === 0 && r.economic.length === 0, r);
  check("member→unknown is unresolved until purpose is established", r.unresolved.length === 1 && r.unresolved[0].direction === "out", r.unresolved);
  check("a transfer is never converted into a sale", r.economic.length === 0 && r.withdrawals.length === 0, null);
}

console.log("routed trade: 200 user input, 399.50 pool-leg inputs");
{
  const legs = [
    mv({ kind: "swap_leg", tx_hash: "0xswap", event_index: 1, route_id: "r1", from: W1, to: P1, asset_id: "ast_usdc", amount: "200" }),
    mv({ kind: "swap_leg", tx_hash: "0xswap", event_index: 2, route_id: "r1", from: ROUTER, to: P2, asset_id: "ast_dai", amount: "199.50" }),
    mv({ kind: "swap_leg", tx_hash: "0xswap", event_index: 3, route_id: "r1", from: P2, to: W1, asset_id: "ast_eth", amount: "0.0655" }),
  ];
  const r = F.reconcile({ members, movements: legs });
  const e = r.economic[0];
  check("one economic transaction: gave 200, received the output", r.economic.length === 1 && e.gave.amount === "200" && e.received.amount === "0.0655", r.economic);
  check("pool-leg inputs total 399.50 kept as venue activity", e.pool_leg_inputs_total === "399.50", e);
  check("user input and pool legs are never added together", !JSON.stringify(r.economic).includes("599.5"), null);
  check("venue legs stay listed separately (3 hops)", r.legs.length === 3 && e.hops === 3, null);
}

console.log("flow-adjusted P&L and a replacement branch");
{
  const p = F.netPnl({ start: "1040", close: "1557.40", contributions: ["500"] });
  check("1,040 + external 500 → 1,557.40 is 17.40 net P&L", p.ok && p.pnl === "17.40", p);
  const runs = [
    { members, branch: { id: "b1", head_hash: "0xaaa" }, movements: [mv({ tx_hash: "0xdep", from: EXT, to: W1, amount: "500", purpose: "deposit" })], valuation: { start: "1040", close: "1557.40", contributions: ["500"] } },
    { members, branch: { id: "b2-replacement", head_hash: "0xbbb" }, movements: [mv({ tx_hash: "0xdep", from: EXT, to: W1, amount: "500", purpose: "deposit" })], valuation: { start: "1040", close: "1555.20", contributions: ["500"] } },
  ];
  const rb = F.replayBranches(runs);
  check("replacement branch closes 1,555.20 → 15.20", rb[1].pnl === "15.20" && rb[0].pnl === "17.40", rb);
  check("both manifests are preserved with distinct hashes", rb.length === 2 && rb[0].manifest_hash !== rb[1].manifest_hash, rb);
  check("an invalid capital base is refused, not computed", F.netPnl({ start: "0", close: "10" }).ok === false && F.netPnl({ start: "x", close: "10" }).ok === false, null);
}

console.log("edge cases");
{
  const dup = mv({ tx_hash: "0xdup", from: EXT, to: W1, amount: "10", purpose: "deposit" });
  const r = F.reconcile({ members, movements: [
    dup, { ...dup },
    mv({ from: EXT, to: P1, amount: "75", on_behalf_of: W2, purpose: "repayment" }),
    mv({ from: W1, to: W2, amount: "100", received_amount: "98" }),
    mv({ kind: "swap_leg", route_id: "r9", from: W1, to: P1, amount: "5", route_candidates: ["r9", "r10"] }),
    mv({ from: W2, to: EXT, amount: "3", traced: false }),
  ] });
  check("a duplicated receipt counts once", r.duplicates.length === 1 && r.contributions.filter((c) => c.kind === "external_deposit").length === 1, r.duplicates);
  check("a delegated repayment is an external contribution, labelled", r.contributions.some((c) => c.kind === "delegated_repayment" && c.amount === "75"), r.contributions);
  check("fee-on-transfer: internal move with an explicit 2.00 cost", r.internal.some((i) => i.received === "98") && r.costs.some((c) => c.kind === "fee_on_transfer" && c.amount === "2.00"), r.costs);
  check("two viable routes are quarantined with the reason", r.quarantine.some((q) => /ambiguous route: 2/.test(q.reason)), r.quarantine);
  check("missing trace coverage is quarantined with the reason", r.quarantine.some((q) => q.reason === "trace coverage missing"), r.quarantine);
  const bad = F.reconcile({ members, movements: [mv({ kind: "swap_leg", route_id: "r5", from: W1, to: P1, amount: "5" })] });
  check("a route with no member output leaves a quarantined residual", bad.economic.length === 0 && bad.quarantine.some((q) => q.ref === "r5"), bad.quarantine);
}

console.log("check 21: fees and transfers stay distinct (#849)");
{
  const r = F.reconcile({ members, movements: [
    mv({ kind: "fee", from: W1, to: P1, amount: "1.25", asset_id: "ast_eth" }),
    mv({ kind: "fee", from: EXT, to: P1, amount: "0.40", asset_id: "ast_eth" }),
    mv({ from: W1, to: W2, amount: "100", received_amount: "101" }),
    mv({ from: W1, to: W2, amount: "50" }),
  ] });
  check("a member-paid fee is a cost, never an internal transfer or contribution", r.costs.length === 1 && r.costs[0].kind === "explicit_fee" && r.costs[0].amount === "1.25" && !r.internal.some((i) => i.amount === "1.25") && r.contributions.length === 0, r);
  check("a fee paid by a non-member is not booked as this book's cost", r.unresolved.some((u) => u.amount === "0.40" && u.reason === "fee not paid by a member") && !r.costs.some((c) => c.amount === "0.40"), r.unresolved);
  check("receiving more than was sent is quarantined, not netted as a negative fee", r.quarantine.some((q) => /does not reconcile/.test(q.reason)) && !r.internal.some((i) => i.received === "101"), r.quarantine);
  check("a plain internal transfer carries no cost", r.internal.length === 1 && r.internal[0].received === "50" && r.costs.length === 1, r.internal);
  const p = F.netPnl({ start: "1000", close: "998.75", contributions: [], withdrawals: [] });
  check("fees reduce P&L through valuation only; they are never added as withdrawals", p.ok && p.pnl === "-1.25", p);
}

console.log("check 24: transaction links preserve source evidence (#852)");
{
  const legs = [
    mv({ kind: "swap_leg", tx_hash: "0xev", event_index: 3, route_id: "rE", from: P2, to: W1, asset_id: "ast_eth", amount: "0.0655" }),
    mv({ kind: "swap_leg", tx_hash: "0xev", event_index: 1, route_id: "rE", from: W1, to: P1, asset_id: "ast_usdc", amount: "200" }),
    mv({ kind: "swap_leg", tx_hash: "0xev", event_index: 2, route_id: "rE", from: ROUTER, to: P2, asset_id: "ast_dai", amount: "199.50" }),
    mv({ kind: "fee", tx_hash: "0xev", event_index: 4, from: W1, to: P1, asset_id: "ast_eth", amount: "0.002" }),
  ];
  const r = F.reconcile({ members, movements: legs });
  const e = r.economic[0];
  check("the swap links to every receipt it was derived from, in event order", e.evidence.join() === "eip155:1:0xev:1,eip155:1:0xev:2,eip155:1:0xev:3", e.evidence);
  check("every evidence ref resolves to a listed venue leg", e.evidence.every((x) => r.legs.some((l) => l.ref === x)), null);
  check("the fee in the same transaction keeps its own receipt", r.costs.some((c) => c.ref === "eip155:1:0xev:4" && c.kind === "explicit_fee"), r.costs);
  const again = F.reconcile({ members, movements: [...legs].reverse() });
  check("the evidence list does not depend on receipt arrival order", again.economic[0].evidence.join() === e.evidence.join(), again.economic[0].evidence);
  const bad = F.reconcile({ members, movements: [legs[1], legs[2]] });
  check("a quarantined route still names the receipts it holds", bad.quarantine.some((q) => q.ref === "rE" && q.evidence.length === 2), bad.quarantine);
}

console.log("incomplete records and address case (#849)");
{
  // Two records both missing an event index must not collapse into one "duplicate".
  const a = { chain: "eip155:1", tx_hash: "0xnoidx", kind: "transfer", from: W1, to: EXT, asset_id: "ast_usdc", amount: "10" };
  const b = { ...a, amount: "20" };
  const r = F.reconcile({ members, movements: [a, b] });
  check("records missing an event index are quarantined, not merged as duplicates", r.duplicates.length === 0 && r.quarantine.length === 2 && r.quarantine.every((q) => /event index/.test(q.reason)), r);
  const r2 = F.reconcile({ members, movements: [mv({ from: W1, to: W2, amount: "1e3" }), mv({ from: W1, to: W2, asset_id: "", amount: "5" }), mv({ kind: "airdrop", from: EXT, to: W1, amount: "5" })] });
  check("a non-decimal amount, a missing asset and an unknown kind are each quarantined with the reason",
    r2.quarantine.length === 3 && /decimal/.test(r2.quarantine.map((q) => q.reason).join()) && /missing asset/.test(r2.quarantine.map((q) => q.reason).join()) && /unknown movement kind/.test(r2.quarantine.map((q) => q.reason).join()) && r2.internal.length === 0, r2.quarantine);
  check("movementProblems lists every missing field", F.movementProblems({}).length === 7 && F.movementProblems(mv({ from: W1, to: W2, amount: "1" })).length === 0, F.movementProblems({}));
  const mixed = new Set([W1.toUpperCase().replace("0X", "0x"), W2]);
  const r3 = F.reconcile({ members: mixed, movements: [mv({ from: W1, to: W2, amount: "300" })] });
  check("a checksummed member address still makes member→member internal", r3.internal.length === 1 && r3.unresolved.length === 0, r3);
}

console.log("duplicate conflicts and route lineage");
{
  const deposit = mv({ from: EXT, to: W1, tx_hash: "test-conflict", amount: "10", purpose: "deposit" });
  const conflict = { ...deposit, amount: "90" };
  const a = F.reconcile({ members, movements: [deposit, conflict] });
  const b = F.reconcile({ members, movements: [conflict, deposit] });
  check("inconsistent receipts at the same event identity are quarantined without contribution",
    a.contributions.length === 0 && a.quarantine.some((q) => /conflicting receipt/.test(q.reason)) &&
    a.manifest_hash === b.manifest_hash, a);
  const malformedDuplicate = F.reconcile({ members, movements: [deposit, { ...deposit, amount: "x" }] });
  check("a malformed copy with a known receipt identity prevents classifying the other copy",
    malformedDuplicate.contributions.length === 0 && malformedDuplicate.quarantine.some((q) => /conflicting receipt/.test(q.reason)), malformedDuplicate);
  const hexReceipt = { ...deposit, tx_hash: "0xabcdef" };
  const hex = F.reconcile({ members, movements: [hexReceipt, { ...hexReceipt, tx_hash: "0xABCDEF" }] });
  check("hexadecimal transaction hash case does not repeat the same receipt",
    hex.contributions.length === 1 && hex.duplicates.length === 1, hex);
  const entry = mv({ tx_hash: "test-route-a", event_index: 1, kind: "swap_leg", route_id: "test-route", from: W1, to: P1, amount: "200" });
  const exit = mv({ tx_hash: "test-route-a", event_index: 3, kind: "swap_leg", route_id: "test-route", from: P2, to: W1, asset_id: "ast_eth", amount: "0.1" });
  const cross = F.reconcile({ members, movements: [entry, { ...exit, tx_hash: "test-route-b" }] });
  check("route ID reuse across transactions cannot create one artificial swap",
    cross.economic.length === 0 && cross.quarantine.some((q) => /multiple transactions/.test(q.reason)), cross);
  const crossChain = F.reconcile({ members, movements: [entry, { ...exit, chain: "eip155:10" }] });
  check("route ID reuse across chains cannot create a same-chain swap",
    crossChain.economic.length === 0 && crossChain.quarantine.some((q) => /multiple transactions/.test(q.reason)), crossChain);
  const missingTrace = mv({ ...entry, event_index: 2, from: ROUTER, to: P2, amount: "199.5", traced: false });
  const incomplete = F.reconcile({ members, movements: [entry, missingTrace, exit] });
  check("a route with an unread intermediate leg is not a confirmed economic transaction",
    incomplete.economic.length === 0 && incomplete.quarantine.some((q) => /route evidence incomplete/.test(q.reason)), incomplete);
  const noRoute = F.reconcile({ members, movements: [{ ...entry, route_id: undefined }, { ...exit, route_id: undefined }] });
  check("missing route IDs cannot be pooled into a synthetic route", noRoute.economic.length === 0 && noRoute.quarantine.length === 2, noRoute);
  const invalid = F.reconcile({ members, movements: [
    mv({ from: EXT, to: W1, purpose: "deposit", amount: "0.0000000000000000001" }),
    mv({ from: W1, to: W2, amount: "10", received_amount: "-2" }),
  ] });
  check("unsupported precision and negative received quantities are quarantined",
    invalid["internal"].length === 0 && invalid.contributions.length === 0 && invalid.quarantine.length === 2, invalid);
  const badFlow = (flow) => { try { return F.netPnl({ start: "10", close: "20", contributions: [flow] }); } catch { return null; } };
  check("invalid flow data refuses P&L without throwing or silently netting", badFlow("x")?.ok === false && badFlow("-1")?.ok === false, null);
}

console.log("split routes, refunds and supplies for a member (#849)");
{
  let e = 0;
  const leg = (from, to, asset_id, amount, o = {}) => mv({ kind: "swap_leg", tx_hash: "0xnet", event_index: e++, route_id: "net", from, to, asset_id, amount, ...o });
  const one = (movements) => F.reconcile({ members, movements });
  const split = [leg(W1, P1, "ast_usdc", "60.10"), leg(W1, P2, "ast_usdc", "40.05"), leg(P1, W1, "ast_eth", "0.02"), leg(P2, W1, "ast_eth", "0.013")];
  const s = one(split);
  check("a split route is one trade: 100.15 given, 0.033 received", s.economic.length === 1 && s.economic[0].gave.amount === "100.15" && s.economic[0].received.amount === "0.033" && s.quarantine.length === 0, s);
  check("the split trade cites all four receipts, and its order does not matter", s.economic[0].evidence.length === 4 && one([...split].reverse()).manifest_hash === s.manifest_hash, s.economic);
  const refund = one([leg(W1, P1, "ast_usdc", "100"), leg(P1, W1, "ast_eth", "0.03"), leg(P1, W1, "ast_usdc", "4.5")]);
  check("a refund of unspent input comes off what was given: 95.50", refund.economic[0]?.gave.amount === "95.50" && refund.economic[0].received.amount === "0.03", refund);
  const across = one([leg(W1, P1, "ast_usdc", "100"), leg(P1, P2, "ast_dai", "99"), leg(P2, W2, "ast_eth", "0.03")]);
  check("paid by one member and received by another is still one trade of the book", across.economic.length === 1 && across.contributions.length === 0 && across.unresolved.length === 0, across);
  for (const [name, legs] of [
    ["two assets received", [leg(W1, P1, "ast_usdc", "100"), leg(P1, W1, "ast_eth", "0.03"), leg(P1, W1, "ast_dai", "5")]],
    ["the output goes to an outsider", [leg(W1, P1, "ast_usdc", "100"), leg(P1, EXT, "ast_eth", "0.03")]],
    ["the only leg is between two members", [leg(W1, W2, "ast_usdc", "100")]],
    ["everything given comes back", [leg(W1, P1, "ast_usdc", "100"), leg(P1, W1, "ast_usdc", "100")]],
  ]) {
    const r = one(legs);
    check(`not a trade when ${name}: quarantined with the reason and every receipt`, r.economic.length === 0 && r.quarantine.length === 1 && r.quarantine[0].evidence.length === legs.length && /net \d assets given/.test(r.quarantine[0].reason), r);
  }
  const forMember = (o) => one([mv({ from: EXT, to: P1, on_behalf_of: W2, amount: "100", ...o })]);
  const fee = forMember({ purpose: "repayment", received_amount: "98" });
  check("a repayment for a member counts what arrived, not what was sent", fee.contributions[0]?.amount === "98" && fee.contributions[0].kind === "delegated_repayment", fee);
  check("a supply for a member is a deposit, not a repayment", forMember({ purpose: "deposit" }).contributions[0]?.kind === "external_deposit", null);
  const unstated = forMember({});
  check("a payment for a member without a stated purpose is unresolved: a repayment is not assumed", unstated.contributions.length === 0 && unstated.unresolved[0]?.direction === "in" && /purpose not established/.test(unstated.unresolved[0].reason), unstated);
  const wd = (received_amount) => one([mv({ from: W1, to: EXT, purpose: "withdrawal", amount: "100", received_amount })]);
  check("a withdrawal counts what was sent; one that arrived larger is quarantined", wd("98").withdrawals[0]?.amount === "100" && wd("101").withdrawals.length === 0 && wd("101").quarantine.length === 1, [wd("98"), wd("101")]);
  const more = forMember({ purpose: "repayment", received_amount: "101" });
  check("more arrived than was sent: quarantined", more.contributions.length === 0 && more.quarantine.length === 1, more);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
