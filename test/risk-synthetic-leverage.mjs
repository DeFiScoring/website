// Risk R12 (#771): synthetic margin, PT leverage, custodian settlement. Research-only fixtures.
import { transferCeiling, billShortfall, retentionBuffer, stressMatched, tracePtLoop, ADMISSION_REQUIREMENTS } from "../worker/lib/risk/synthetic-leverage.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
{
  const c = transferCeiling({ venue: "venue_test", margin_mode: "cross", rules_version: "rules_test_1",
    balances: [{ id: "usd_bal_1", amount: "12000", view: "spot" }, { id: "usd_bal_1", amount: "12000", view: "margin" }],
    initial_margin: "5000", notional: "100000", retention_rate: "0.10" });
  check("equity 12,000, IM 5,000, 10% retention of 100,000 → transferable at most 2,000", c.transfer_ceiling === "2000", c);
  check("a balance shown in spot and margin enters once", c.equity === "12000" && c.counted_balances.length === 1);
  check("a 3,000 bill stays at least 1,000 short", billShortfall({ ceiling: c.transfer_ceiling, bill: "3000" }).at_least === "1000");
}
{
  const a = retentionBuffer({ notional: "100000", retention_rate: "0.005", remaining_margin: "700" });
  const b = retentionBuffer({ notional: "100000", retention_rate: "0.008", remaining_margin: "700", rebates: [{ amount: "150", reconciled_receipt: false }] });
  check("retention 0.5% → 0.8% with 700 remaining moves buffer +200 → −100 at fixed price", a.buffer === "200" && b.buffer === "-100", { a, b });
  check("no execution is inferred", a.execution_inferred === false && b.execution_inferred === false);
  check("a contingent rebate stays unavailable until a reconciled receipt", b.rebate_unavailable === "150");
  const c = retentionBuffer({ notional: "100000", retention_rate: "0.008", remaining_margin: "700", rebates: [{ amount: "150", reconciled_receipt: "rcpt_test_1" }] });
  check("…and counts once reconciled", c.buffer === "50");
}
{
  const s = stressMatched({ underlying_qty: "10", price: "2000", funding_rate_per_day: "0.001", days: 5, margin: "500", custodian_claim: "3000", release_delay_days: 4, settlement_due_days: 2 });
  check("matched long/short: net directional 0, underlying counted once (20,000)", s.net_directional === "0" && s.underlying_counted_once === "20000" && s.gross_exposure === "40000");
  check("adverse funding 0.1%/day × 5 days on 20,000 = 100, margin 500 → 400, 100 unavailable", s.funding_cost === "100" && s.margin_after_funding === "400" && s.unavailable_margin === "100", s);
  check("a custodian release delayed past settlement is a missed settlement with 0 available", s.custodian.missed_settlement && s.custodian.available_by_settlement === "0");
  check("no default forecast is produced", s.default_forecast === null);
}
{
  const edges = [
    { from: "wallet", to: "pt_mkt", kind: "buy", amount: "100" },
    { from: "pt_mkt", to: "lend_mkt", kind: "collateral", amount: "100" },
    { from: "lend_mkt", to: "wallet2", kind: "borrow", amount: "70" },
    { from: "wallet2", to: "pt_mkt2", kind: "buy", amount: "70" },
    { from: "pt_mkt2", to: "lend_mkt", kind: "collateral", amount: "70" },
  ];
  // lend_mkt has one outgoing edge (borrow 70) → following it again repeats an edge.
  const pre = tracePtLoop({ edges, discount: "0.05", expired: false, conversion_evidence: true, start: "wallet" });
  check("PT loop traces to underlying 170, discount 5%, debt 70", pre.underlying_at_face === "170" && pre.pt_value === "323/2" && pre.debt === "70", pre);
  check("a repeated edge stops recursion with an explicit unresolved amount", pre.unresolved?.reason === "repeated_edge" && pre.unresolved.amount === "70", pre.unresolved);
  const post = tracePtLoop({ edges, discount: "0.05", expired: true, conversion_evidence: true, start: "wallet" });
  check("after expiry with conversion evidence: value at face 170, net 100", post.pt_value === "170" && post.net === "100");
  const noev = tracePtLoop({ edges, discount: "0.05", expired: true, conversion_evidence: false, start: "wallet" });
  check("after expiry without conversion evidence: value unresolved", noev.pt_value === null && noev.value_state === "unresolved_missing_conversion_evidence");
  check("admission requirements are documented", ADMISSION_REQUIREMENTS.length >= 4);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
