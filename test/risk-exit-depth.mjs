// Assurance X5 (#825): exit depth, operational delays and overlapping liquidity claims. Fixtures only.
import { readFileSync } from "node:fs";
import { Q } from "../worker/lib/risk/liquidation-journal.js";
import { executableSize, trade, shareCapacity, exitBuckets, competingExits, completionAt, l2Timing, usableByHorizon, assumptionsGrid, ASSUMPTIONS_GRID_FIELDS } from "../worker/lib/risk/exit-depth.js";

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
// S09: source retries and conflicting observations cannot mint extra quote capacity.
{
  const quote = DS18.quotes[0];
  const same = { ...quote, size: "52.0" };
  const duplicate = exitBuckets({ amount: "150", ...DS18, quotes: [quote, same] });
  check("repeated quote ID with equivalent size enters once (42 + 52 + 56)", duplicate.executable === "42" &&
    duplicate.conditional === "52" && duplicate.unresolved === "56", duplicate);
  const two = competingExits({ exits: [{ id: "A", amount: "80" }, { id: "B", amount: "100" }],
    ...DS18, quotes: [quote, same] });
  check("repeated quote IDs share capacity across simultaneous exits (38 + 14 conditional)",
    two[0].conditional === "38" && two[1].conditional === "14" && two[1].unresolved === "86", two);
  for (const ambiguous of [{ ...quote, size: "53" }, { ...quote, state: "disputed" }]) {
    for (const quotes of [[quote, ambiguous], [ambiguous, quote]]) {
      const b = exitBuckets({ amount: "100", ...DS18, quotes });
      check("conflicting quote observations are refused in either order", b.conditional === "0" &&
        b.unresolved === "58" && b.quotes[0]?.state === "conflicting_quote", b);
    }
  }
  const combined = competingExits({ exits: [{ id: "A", amount: "100" }, { id: "B", amount: "100" }],
    ...DS18, quotes: [quote, { ...quote, size: "53" }] });
  check("ambiguous shared quote cannot fund either exit", combined.every(e => e.conditional === "0"), combined);
}
const throws = (f) => { try { f(); return false; } catch (e) { return !/division by zero/.test(e.message); } };
{
  // Version 3 boundaries.
  const neg = shareCapacity("100", [{ id: "a", amount: "-50" }, { id: "b", amount: "150" }]);
  check("a negative claim cannot raise what others may take (b gets 100, not 150)", neg.claims[1].filled === "100" && neg.claims[0].state === "invalid_amount" && neg.filled_total === "100", neg);
  check("one claim listed twice takes capacity once", shareCapacity("100", [{ id: "a", amount: "80" }, { id: "a", amount: "80.0" }]).filled_total === "80");
  const two = shareCapacity("100", [{ id: "a", amount: "80" }, { id: "a", amount: "60" }, { id: "b", amount: "80" }]);
  check("one claim with two amounts takes nothing, and its open amount is unknown", two.claims[0].filled === "0" && two.claims[0].unresolved === null && two.claims[1].filled === "80", two);
  const quoted = exitBuckets({ amount: "100", ...DS18, quotes: [{ id: "bad", size: "-5" }] });
  check("a negative quote is refused: 42 executable, 58 unresolved", quoted.conditional === "0" && quoted.unresolved === "58" && quoted.quotes[0].state === "invalid_quote", quoted);
  check("one exit listed twice uses depth once", competingExits({ exits: [{ id: "A", amount: "42" }, { id: "A", amount: "42" }], ...DS18 }).length === 1);
  check("negative depth already used cannot add depth", throws(() => exitBuckets({ amount: "100", ...DS18, depth_used: "-10" })));
  check("a slippage limit of 1 has no largest size and says so; just below 1 it does", throws(() => executableSize(DS18.pool, "1")) && executableSize(DS18.pool, "0.99").toString() === "203742");
  check("a zero sale has no average price", trade(DS18.pool, "0").avg_vs_mid === null);

  const at = (confirmed_at, o = {}) => completionAt({ amount: "42", base_hours: 1, deadline_hours: 24, ops: { confirmed_at, ...o } });
  check("a confirmation exactly at the deadline counts; later it is a missed deadline", at(24).state === "confirmed" && at(24.5).state === "confirmed_late" && at(24.5).missed_deadline && at(24.5).usable_by_deadline === "0", at(24.5));
  check("a conversion cap leaves the rest owed at the deadline (30 usable, 12 owed)", at(2, { conversion_cap: "30" }).unresolved_at_deadline === "12");
  check("a confirmation dated before the exit started is not accepted", completionAt({ amount: "1", start_hours: 5, base_hours: 1, deadline_hours: 24, ops: { confirmed_at: 4 } }).state === "unconfirmed");
  check("a negative delay cannot shorten the exit", throws(() => at(null, { keeper_outage_hours: -10 })));
  check("L2 bounds that are crossed are unavailable", l2Timing({ lower_hours: 10, upper_hours: 2, source: "doc_test_l2" }).state === "unavailable");

  const leg = (o) => ({ id: "a", kind: "confirmed", amount: "10", available_hours: 1, ...o });
  const [late] = usableByHorizon([leg({ available_hours: null })], [2]);
  check("cash with no known time is not usable at any horizon", late.without_optional === "0" && late.untimed === "10", late);
  check("one leg listed twice counts once; two versions of it count for nothing", usableByHorizon([leg(), leg()], [2])[0].without_optional === "10"
    && usableByHorizon([leg(), leg({ amount: "11" })], [2])[0].without_optional === "0" && usableByHorizon([leg(), leg({ amount: "11" })], [2])[0].conflicting_legs[0] === "a");
}
{
  const grid = assumptionsGrid({ amount: "100", ...DS18, base_hours: 1, quote_hours: 24 },
    { max_slippage: ["0.01", "0.02"], keeper_outage_hours: [0, 30], paused: [false, true], conversion_cap: [null, "30"] }, [1, 24, 168]);
  const row = (o) => grid.rows.find((r) => Object.entries(o).every(([k, v]) => r.assumptions[k] === v));
  const usable = (r) => r.usable.map((u) => `${u.without_optional}/${u.with_optional}`).join(" ");
  check("the grid has one row per combination (2 × 2 × 2 × 2)", grid.rows.length === 16);
  check("every row accounts for all 100 units", grid.rows.every((r) => Q.of(r.executable).add(r.conditional).add(r.unresolved).cmp(100) === 0));
  const open = { max_slippage: "0.02", keeper_outage_hours: 0, paused: false, conversion_cap: null };
  check("baseline: 42 usable from hour 1, 94 with the unconfirmed quote from hour 24", usable(row(open)) === "42/42 42/94 42/94", row(open));
  check("a 30-hour keeper outage leaves nothing within a day", usable(row({ ...open, keeper_outage_hours: 30 })) === "0/0 0/0 42/94");
  check("a pause leaves nothing usable and all 100 unresolved", usable(row({ ...open, paused: true })) === "0/0 0/0 0/0" && row({ ...open, paused: true }).unresolved === "100");
  check("a conversion cap of 30 limits the pool part", usable(row({ ...open, conversion_cap: "30" })) === "30/30 30/82 30/82");
  check("a quote with no timing evidence is never usable, even as optional cash", assumptionsGrid({ amount: "100", ...DS18, base_hours: 1 }, {}, [168]).rows[0].usable[0].with_optional === "42");
  check("an unknown grid axis is refused", throws(() => assumptionsGrid({ amount: "1", ...DS18, base_hours: 1 }, { slippage: ["0.1"] }, [1])));
}
{
  // Independent oracle: Python, depth found by bisection and exits served one unit at a time.
  const { exits } = JSON.parse(readFileSync(new URL("./fixtures/risk-exit-mandate-oracle.json", import.meta.url), "utf8"));
  const run = (c) => competingExits(c).map(({ id, executable, conditional, unresolved }) => ({ id, executable, conditional, unresolved }));
  const wrong = exits.filter((c) => JSON.stringify(run(c)) !== JSON.stringify(c.expected));
  check(`the Python oracle agrees on all ${exits.length} sets of competing exits`, exits.length === 60 && !wrong.length, wrong[0] && { ...wrong[0], got: run(wrong[0]) });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
