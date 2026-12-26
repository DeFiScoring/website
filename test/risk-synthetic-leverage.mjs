// Risk R12 (#771): synthetic margin, PT leverage, custodian settlement. Research-only fixtures.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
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

// Boundaries (S13, DFS-20261218-S13): order independence, sign, uncovered funding, branches.
{
  const rules = { venue: "venue_test", margin_mode: "cross", rules_version: "rules_test_1", initial_margin: "5000", notional: "100000", retention_rate: "0.10" };
  const a = transferCeiling({ ...rules, balances: [{ id: "b1", amount: "12000", view: "spot" }, { id: "b1", amount: "9000", view: "margin" }] });
  const b = transferCeiling({ ...rules, balances: [{ id: "b1", amount: "9000", view: "margin" }, { id: "b1", amount: "12000", view: "spot" }] });
  check("one balance id with two amounts is refused, not resolved to whichever came first",
    a.state === "conflicting_balance" && a.transfer_ceiling === null && a.balance_id === "b1" && JSON.stringify(a.amounts) === '["12000","9000"]', a);
  check("…and the refusal is the same in either input order", JSON.stringify(a) === JSON.stringify(b), { a, b });
  check("a refused ceiling leaves the whole bill unmet", billShortfall({ ceiling: a.transfer_ceiling, bill: "3000" }).at_least === "3000");
  const same = transferCeiling({ ...rules, balances: [{ id: "b1", amount: "12000.00", view: "spot" }, { id: "b1", amount: "12000", view: "margin" }] });
  check("the same amount in two spellings is one balance", same.state === "assessed" && same.equity === "12000" && same.transfer_ceiling === "2000", same);
  const edge = transferCeiling({ ...rules, balances: [{ id: "b1", amount: "10000" }] });
  check("boundary: equity exactly at the requirement gives a ceiling of 0, not negative", edge.transfer_ceiling === "0", edge);
  const under = transferCeiling({ ...rules, balances: [{ id: "b1", amount: "7000" }] });
  check("below the requirement the ceiling is 0, never negative", under.transfer_ceiling === "0" && billShortfall({ ceiling: under.transfer_ceiling, bill: "3000" }).at_least === "3000", under);
}
{
  const base = { underlying_qty: "10", price: "2000", days: 5, margin: "500", custodian_claim: "3000", release_delay_days: 1, settlement_due_days: 2 };
  const fav = stressMatched({ ...base, funding_rate_per_day: "-0.001" });
  check("favourable funding: unavailable margin 0, never negative; the 100 credit is reported, not counted",
    fav.unavailable_margin === "0" && fav.margin_after_funding === "500" && fav.funding_credit_unreconciled === "100" && fav.funding_cost === "-100", fav);
  const big = stressMatched({ ...base, funding_rate_per_day: "0.01" });
  check("funding 1,000 against margin 500: all 500 unavailable and 500 reported uncovered",
    big.unavailable_margin === "500" && big.margin_after_funding === "0" && big.funding_uncovered === "500", big);
  const exact = stressMatched({ ...base, funding_rate_per_day: "0.005" });
  check("boundary: funding exactly equal to margin leaves 0 and nothing uncovered", exact.margin_after_funding === "0" && exact.funding_uncovered === "0" && exact.unavailable_margin === "500", exact);
  const un = stressMatched({ ...base, funding_rate_per_day: "0.001", long_qty: "10", short_qty: "9" });
  check("an unmatched pair reports its net directional exposure (10 long, 9 short at 2,000 = 2,000)",
    un.net_directional === "2000" && un.gross_exposure === "38000" && un.underlying_counted_once === "20000" && un.funding_cost === "90", un);
  const due = stressMatched({ ...base, funding_rate_per_day: "0", release_delay_days: 2, settlement_due_days: 2 });
  check("boundary: a release on the settlement day is in time", due.custodian.missed_settlement === false && due.custodian.available_by_settlement === "3000");
}
{
  const edges = [
    { from: "wallet", to: "pt_mkt", kind: "buy", amount: "100" },
    { from: "pt_mkt", to: "lend_a", kind: "collateral", amount: "60" },
    { from: "pt_mkt", to: "lend_b", kind: "collateral", amount: "40" },
    { from: "lend_a", to: "wallet2", kind: "borrow", amount: "30" },
  ];
  const br = tracePtLoop({ edges, discount: "0.05", expired: false, conversion_evidence: true, start: "wallet" });
  check("a node with two outgoing edges stops with branch_not_traced and the untraced amount, not a silent first-edge pick",
    br.unresolved?.reason === "branch_not_traced" && br.unresolved.at_node === "pt_mkt" && br.unresolved.amount === "100" && br.complete === false, br);
  const lin = tracePtLoop({ edges: [{ from: "w", to: "p", kind: "buy", amount: "50" }], discount: "0", expired: false, conversion_evidence: true, start: "w" });
  check("a path that ends without repeating is complete", lin.complete === true && lin.unresolved === null && lin.net === "50", lin);
}

// Inputs nobody knows, or that cannot be right (#771): no figure, and the reason.
{
  const acct = (o) => transferCeiling({ balances: [{ id: "a", amount: "100" }], initial_margin: "10", notional: "500", retention_rate: "0.1", rules_version: "v1", ...o });
  const none = (r, f) => r.state === "invalid_input" && r.transfer_ceiling === null && r.fields.join() === f;
  check("a short position's notional is a size: a negative one gives no ceiling instead of a higher one", acct({}).transfer_ceiling === "50" && none(acct({ notional: "-500" }), "notional"), acct({ notional: "-500" }));
  check("an unknown margin, balance or rules version gives no ceiling, so the whole bill is unmet", none(acct({ initial_margin: null }), "initial_margin") && none(acct({ balances: [{ id: "a", amount: null }] }), "balance:a") && none(acct({ rules_version: undefined }), "rules_version") && billShortfall({ ceiling: acct({ initial_margin: null }).transfer_ceiling, bill: "7" }).at_least === "7");
  const buf = (o) => retentionBuffer({ notional: "500", retention_rate: "0.1", remaining_margin: "-10", ...o });
  check("the same for the buffer, whose margin may be below zero", buf({}).buffer === "-60" && buf({ notional: "-500" }).buffer === null && buf({ retention_rate: null }).fields[0] === "retention_rate" && buf({ rebates: [{ id: "r", amount: "-5", reconciled_receipt: true }] }).fields[0] === "rebate:r");
  const e = (from, to, kind, amount) => ({ from, to, kind, amount }), loop = (o) => tracePtLoop({ edges: [e("a", "b", "buy", "100")], discount: "0.1", expired: false, start: "a", ...o });
  const sold = loop({ edges: [e("a", "b", "buy", "100"), e("b", "c", "sell", "60")] });
  check("a step of an unknown kind is not passed over", sold.complete === false && sold.unresolved.reason === "unknown_edge_kind" && sold.unresolved.at_edge === "b->c#sell", sold);
  const apart = loop({ edges: [e("a", "b", "buy", "100"), e("x", "y", "borrow", "90")] }), nowhere = loop({ start: "z" });
  check("debt the walk never reaches leaves the trace incomplete, and so does a start nobody listed", apart.complete === false && apart.unresolved.edges.join() === "x->y#borrow" && nowhere.unresolved?.reason === "edges_not_reached", [apart, nowhere]);
  const v = [loop({ expired: undefined }), loop({ discount: null }), loop({ discount: "2" }), loop({ discount: "-0.1" })];
  check("without a known expiry or a discount from 0 to 1 there is no value", v.every((x) => x.pt_value === null && x.net === null && x.pt_units === "100") && v.map((x) => x.value_state).join() === "unresolved_expiry_unknown,unresolved_discount,unresolved_discount,unresolved_discount" && loop({ discount: "1" }).net === "0", v);
}

// S09 independent Python Fraction oracle; frozen so this runner needs no Python.
{
  const cases = JSON.parse(readFileSync(new URL("./fixtures/risk-pt-loop-oracle.json", import.meta.url), "utf8"));
  for (const { id, input, expected } of cases) {
    const actual = tracePtLoop(input);
    check("PT oracle " + id, isDeepStrictEqual(actual, expected), { actual, expected });
  }
}
// The safety bound must distinguish a complete 1,000-edge path and an
// unfinished one. The undiscovered suffix is not a zero exposure.
{
  const input = { start: "n0", discount: "0.05", expired: false, conversion_evidence: false };
  const chain = (n) => Array.from({ length: n }, (_, i) => ({ from: "n" + i, to: "n" + (i + 1), kind: "buy", amount: "1" }));
  for (const n of [999, 1000]) {
    const v = tracePtLoop({ ...input, edges: chain(n) });
    check("exact traversal boundary: " + n + " edges finish", v.complete && v.unresolved === null && v.pt_units === String(n), v);
  }
  const v = tracePtLoop({ ...input, edges: chain(1001) });
  check("edge 1001 remains unresolved; no assurance that omitted amount is zero",
    !v.complete && isDeepStrictEqual(v.unresolved, { at_node: "n1000", reason: "step_limit", amount: null }) &&
    v.pt_units === "1000" && v.net === "950", v);
}
// Seeded permutation/duplicate properties in integer money units, with
// independent integer arithmetic (not the library's Q implementation).
{
  let seed = 20261221;
  function next(n) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; }
  function shuffle(a) {
    const b = [...a];
    for (let i = b.length - 1; i > 0; i--) { const j = next(i + 1); [b[i], b[j]] = [b[j], b[i]]; }
    return b;
  }
  const failures = [];
  for (let i = 0; i < 256; i++) {
    const amounts = Array.from({ length: 1 + next(5) }, () => next(20000));
    const balances = amounts.map((amount, j) => ({ id: "b" + j, amount: String(amount) }));
    const duplicated = [...balances, ...balances.map(b => ({ ...b, amount: b.amount + ".00" }))];
    const initial = next(30000), notional = next(30000) * 10;
    const requirement = Math.max(initial, notional / 10);
    const equity = amounts.reduce((a, b) => a + b, 0);
    const expected = String(Math.max(0, equity - requirement));
    const rules = { initial_margin: String(initial), notional: String(notional), retention_rate: "0.1",
      venue: "fixture", margin_mode: "cross", rules_version: "fixture-v1" };
    const actual = [balances, duplicated, shuffle(duplicated), [...duplicated].reverse()].map(b => transferCeiling({ ...rules, balances: b }));
    if (!actual.every(v => v.state === "assessed" && v.equity === String(equity) &&
        v.requirement === String(requirement) && v.transfer_ceiling === expected &&
        v.counted_balances.length === amounts.length)) failures.push({ i, expected, actual });
    const conflict = [...duplicated, { id: balances[0].id, amount: String(amounts[0] + 1) }];
    const rejected = [conflict, shuffle(conflict), [...conflict].reverse()].map(b => transferCeiling({ ...rules, balances: b }));
    if (!rejected.every(v => v.state === "conflicting_balance" && v.transfer_ceiling === null && v.equity === null))
      failures.push({ i, rejected });
  }
  check("256 seeded balance sets: exact ceiling, duplicate and permutation invariance (1,024 assessed, 768 refused)",
    failures.length === 0, failures.slice(0, 2));
}
// Boundaries (version 4).
{
  const base = { underlying_qty: "10", price: "100", funding_rate_per_day: "0.001", days: 5, margin: "100", custodian_claim: "50", release_delay_days: 9, settlement_due_days: 9 };
  check("release on the settlement day is in time", stressMatched(base).custodian.missed_settlement === false && stressMatched({ ...base, release_delay_days: 10 }).custodian.missed_settlement === true);
  for (const [field, value] of [["release_delay_days", undefined], ["release_delay_days", "10"], ["settlement_due_days", null], ["days", -1], ["margin", "-1"], ["price", null], ["custodian_claim", undefined], ["funding_rate_per_day", undefined]]) {
    const r = stressMatched({ ...base, [field]: value });
    check(`${field} = ${JSON.stringify(value) ?? "missing"}: invalid_input and no figure`, r.state === "invalid_input" && r.fields.join() === field && r.custodian === null && r.margin_after_funding === null, r);
  }
  const reb = (rebates) => retentionBuffer({ notional: "1000", retention_rate: "0.1", remaining_margin: "50", rebates });
  const row = { id: "r1", amount: "50", reconciled_receipt: "rcpt_test_1" };
  check("one rebate listed twice counts once", reb([row, { ...row }]).buffer === "0" && reb([row, { ...row, id: "r2" }]).buffer === "50");
  check("one rebate id with two amounts, or two receipt states, is refused in either order", [[row, { ...row, amount: "51" }], [{ ...row, amount: "51" }, row], [row, { ...row, reconciled_receipt: false }]].every((x) => reb(x).state === "conflicting_rebate" && reb(x).buffer === null));
}
{
  const base = { underlying_qty: "1", price: "100", funding_rate_per_day: "0.01", days: 1, margin: "10", custodian_claim: "5", release_delay_days: 1, settlement_due_days: 2 };
  const bad = [["price", "abc"], ["funding_rate_per_day", "x"], ["margin", "1e3"], ["days", 1e-9]].map(([k, v]) => [k, stressMatched({ ...base, [k]: v })]);
  check("a stress input that is not a number is named, never a crash", bad.every(([k, r]) => r.state === "invalid_input" && r.fields.join() === k && r.margin_after_funding === null), bad);
  check("part of a day accrues part of the funding: 100 × 1% × 1.5 = 1.5; a negative rate is still allowed", stressMatched({ ...base, days: 1.5 }).funding_cost === "3/2" && stressMatched({ ...base, funding_rate_per_day: "-0.01" }).funding_credit_unreconciled === "1");
  const loop = (edges, o = {}) => tracePtLoop({ edges, discount: "0.1", expired: false, start: "a", ...o });
  const buy = { from: "a", to: "b", kind: "buy", amount: "10" };
  const odd = [null, undefined, "-5", "lots"].map((amount) => loop([buy, { from: "b", to: "c", kind: "borrow", amount }]));
  check("a loan whose amount is unknown or negative stops the trace; it is not a debt of zero, nor below it", odd.every((r) => !r.complete && r.unresolved.reason === "unusable_amount" && r.unresolved.at_edge === "b->c#borrow" && r.debt === "0"), odd);
  const face = ["-1", null, "par"].map((face_per_pt) => loop([buy], { face_per_pt }));
  check("without a usable face value there is no value", face.every((r) => r.pt_value === null && r.net === null && r.underlying_at_face === null && r.value_state === "unresolved_face"), face);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
