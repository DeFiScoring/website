// Assurance X5 (#825): exit depth, operational delays and overlapping liquidity claims. Fixtures only.
import { executableSize, trade, shareCapacity, exitBuckets, competingExits, completionAt, l2Timing, usableByHorizon, ASSUMPTIONS_GRID_FIELDS } from "../worker/lib/risk/exit-depth.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
// DS-18 fixture: a 2,058/2,058 pool with no fee at a 2% slippage limit gives 42 units of executable depth;
// one solver quote of 52 (unconfirmed); no other route.
const DS18 = { pool: { x: "2058", y: "2058", fee: "0" }, max_slippage: "0.02", quotes: [{ id: "solver_test_1", size: "52", state: "quoted" }] };
{
  const p = { x: "10000", y: "10000", fee: "0.003" };
  const small = trade(p, "10");
  check("isolated small trade executes close to mid (≥ 99.6%)", small.avg_vs_mid.cmp("0.996") >= 0, small.avg_vs_mid.toFixed(6));
  const big = trade(p, "5000");
  check("thin-depth reversal: a large trade gets far worse than mid (< 70%)", big.avg_vs_mid.cmp("0.7") < 0, big.avg_vs_mid.toFixed(6));
  const lim = executableSize(p, "0.01");
  const atLim = trade(p, lim.toString());
  check("at the executable size the average price is exactly at the slippage limit", atLim.avg_vs_mid.cmp("0.99") === 0, atLim.avg_vs_mid.toString());
  check("a fee above the slippage limit leaves no executable size", executableSize({ x: "100", y: "100", fee: "0.05" }, "0.01").isZero());
}
{
  const b = exitBuckets({ amount: "100", ...DS18 });
  check("DS-18: 100 units → 42 executable, 52 conditional, 6 unresolved (underlying token units)", b.executable === "42" && b.conditional === "52" && b.unresolved === "6" && b.units === "underlying token units", b);
  check("the conditional quote is never confirmed", b.quotes[0].confirmed === false);
  const two = competingExits({ exits: [{ id: "A", amount: "100" }, { id: "B", amount: "100" }], ...DS18 });
  const sumExec = two.reduce((a, e) => a + Number(e.executable), 0), sumCond = two.reduce((a, e) => a + Number(e.conditional), 0);
  check("two simultaneous exits never consume more than the executable depth (42) or quote (52)", sumExec === 42 && sumCond === 52, two);
  check("every unresolved claim is retained (A 6, B 100)", two[0].unresolved === "6" && two[1].unresolved === "100");
  const rev = competingExits({ exits: [{ id: "B", amount: "30" }, { id: "A", amount: "100" }], ...DS18 });
  check("ordering changes who gets depth: B first takes 30, leaving A 12 executable and 52 conditional, 36 unresolved",
    rev[0].executable === "30" && rev[1].executable === "12" && rev[1].conditional === "52" && rev[1].unresolved === "36", rev);
  const sc = shareCapacity("100", [{ id: "c1", amount: "80" }, { id: "c2", amount: "80" }]);
  check("shared capacity: two 80-unit claims on 100 fill 100 combined, 60 unresolved", sc.filled_total === "100" && sc.claims[1].unresolved === "60");
  const disputed = exitBuckets({ amount: "100", ...DS18, quotes: [{ id: "solver_test_1", size: "52", state: "disputed" }] });
  check("a disputed quote is not used: 42 executable, 58 unresolved", disputed.conditional === "0" && disputed.unresolved === "58");
}
{
  const ok = completionAt({ amount: "42", base_hours: 1, deadline_hours: 24, ops: { confirmed_at: 2 } });
  check("normal completion confirmed before the deadline", ok.state === "confirmed" && ok.usable_by_deadline === "42");
  const keeper = completionAt({ amount: "42", base_hours: 1, deadline_hours: 24, ops: { keeper_outage_hours: 30 } });
  check("keeper outage → unconfirmed, missed cash deadline", keeper.state === "unconfirmed" && keeper.missed_deadline && keeper.reasons.includes("keeper_outage"));
  const live = completionAt({ amount: "42", base_hours: 1, deadline_hours: 24, ops: { liveness_delay_hours: 48 } });
  check("liveness delay → missed deadline, nothing usable", live.missed_deadline && live.usable_by_deadline === "0");
  check("disputed quote → unconfirmed", completionAt({ amount: "52", base_hours: 1, deadline_hours: 24, ops: { quote_disputed: true } }).state === "unconfirmed");
  check("stale oracle blocks", completionAt({ amount: "1", base_hours: 1, deadline_hours: 24, ops: { oracle_stale: true } }).state === "blocked");
  check("protocol pause blocks", completionAt({ amount: "1", base_hours: 1, deadline_hours: 24, ops: { paused: true } }).reasons.includes("protocol_paused"));
  const cap = completionAt({ amount: "42", base_hours: 1, deadline_hours: 24, ops: { conversion_cap: "30", confirmed_at: 2 } });
  check("conversion cap limits usable amount to 30", cap.usable_by_deadline === "30" && cap.reasons.includes("conversion_cap"));
  check("uncertain completion (no confirmation) stays unconfirmed even if the ETA is early", completionAt({ amount: "42", base_hours: 1, deadline_hours: 24 }).state === "unconfirmed");
  check("L2 timing without a documented source is unavailable; never enrolled, no inferred remote receipt", l2Timing({}).state === "unavailable" && l2Timing({}).enrollment === "none");
  check("with documented bounds it is conditional research only", l2Timing({ lower_hours: 0.5, upper_hours: 24, source: "doc_test_l2" }).state === "conditional_research");
}
{
  const h = usableByHorizon([
    { kind: "confirmed", amount: "10", available_hours: 0 }, { kind: "executable", amount: "42", available_hours: 1 },
    { kind: "conditional", amount: "52", available_hours: 24 },
  ], [0, 1, 24, 168]);
  check("usable cash by horizon without optional liquidity: 10, 52, 52, 52", h.map((x) => x.without_optional).join() === "10,52,52,52", h);
  check("with optional liquidity the conditional part is labelled, never merged", h[2].with_optional === "104" && h[2].conditional_part === "52");
  check("assumptions grid fields published", ASSUMPTIONS_GRID_FIELDS.length >= 10);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
