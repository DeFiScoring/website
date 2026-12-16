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
    mv({ from: EXT, to: P1, amount: "75", on_behalf_of: W2 }),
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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
