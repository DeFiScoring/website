// Risk R9 (#768): concentrated-liquidity principal and fee receivables. Synthetic pool.
import { readFileSync } from "node:fs";
import { openPosition, accrueFees, removeLiquidity, collect, reconcile, portfolioTotal, versusHolding, rangeStatus } from "../worker/lib/risk/lp-ledger.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
{
  const p = openPosition({ id: "lp_test_1", range: { lower: -100, upper: 100 }, liquidity: "1024" });
  accrueFees(p, { checkpoint: "blk_1", growth_delta_x128: String(1n << 119n) });
  check("1,024 × 2^119 / 2^128 adds 2 raw units", p.fees_raw === 2n);
  accrueFees(p, { checkpoint: "blk_1", growth_delta_x128: String(1n << 119n) });
  check("…once (same checkpoint replayed)", p.fees_raw === 2n);
  const r = reconcile({ expected: "100", received: "99" });
  check("100 expected vs 99 received keeps one unresolved unit", r.unresolved === "1" && r.state === "unresolved");
}
{
  const p = openPosition({ id: "lp_test_2", range: { lower: 0, upper: 10 }, liquidity: "1" });
  const incomeBefore = p.income.toString();
  removeLiquidity(p, { principal: "100", fees: "7" });
  check("removing liquidity: 100 principal + 7 fees → 107 receivable", p.receivable.amount.toString() === "107" && p.receivable.split.fees.toString() === "7");
  collect(p, { amount: "60", receipt_id: "rc1" });
  check("collecting 60 leaves 47 and creates no new income", p.receivable.amount.toString() === "47" && p.income.toString() === incomeBefore);
  collect(p, { amount: "60", receipt_id: "rc1" });
  check("a replayed collection is a no-op", p.receivable.amount.toString() === "47");
  const u = openPosition({ id: "lp_test_3", range: { lower: 0, upper: 10 }, liquidity: "1" });
  removeLiquidity(u, { total: "107" });
  check("insufficient evidence keeps the split unknown", u.receivable.split === "unknown" && u.receivable.amount.toString() === "107");
}
{
  const ok = portfolioTotal({ positions: ["a"], canonical_block: 100, prices: { Y: "1" }, reads: [{ position: "a", block: 100, response_complete: true, amounts: { X: "0", Y: "360" } }] });
  check("verified zero X and 360 Y at price one → 360", ok.complete && ok.total === "360", ok);
  const blk = (reads, positions = ["a"]) => portfolioTotal({ positions, canonical_block: 100, prices: { Y: "1" }, reads });
  check("positive unpriced X blocks completeness", blk([{ position: "a", block: 100, response_complete: true, amounts: { X: "5", Y: "360" } }]).blocked?.[0].reason === "unpriced_positive_amount");
  check("a short position response blocks", blk([{ position: "a", block: 100, response_complete: false, amounts: {} }]).blocked?.[0].reason === "short_response");
  check("mixed block heights block", blk([{ position: "a", block: 100, response_complete: true, amounts: { Y: "1" } }, { position: "b", block: 101, response_complete: true, amounts: { Y: "1" } }], ["a", "b"]).blocked?.some((b) => b.reason === "mixed_block_heights"));
  check("an unread second position blocks", blk([{ position: "a", block: 100, response_complete: true, amounts: { Y: "1" } }], ["a", "b"]).blocked?.some((b) => b.reason === "unread_position" && b.position === "b"));
}
{
  const v = versusHolding({ holding_value: "390", principal: "330", fees: "20", costs: "5" });
  check("opening 240 Y, holding 390 Y, LP 330 + 20 − 5 = 345 → 45 Y short of holding", v.lp_value === "345" && v.shortfall_vs_holding === "45", v);
  const o = rangeStatus({ range: { lower: 0, upper: 10 }, current_tick: 12, amounts: { X: "0", Y: "240" } });
  check("out-of-range inventory stays visible without assumed fee accrual", !o.in_range && o.inventory.Y === "240" && o.deployed && !o.earning && !o.fee_accrual_assumed);
}

/* ---------- independent reference and refusals ---------- */
const oracle = JSON.parse(readFileSync(new URL("./fixtures/risk-ledger-oracle.json", import.meta.url), "utf8")); // scripts/oracle/ledger_oracle.py, frozen
const refused = (f) => { try { f(); return false; } catch (e) { return e instanceof RangeError; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
{
  const bad = oracle.lp.map((c) => {
    const p = openPosition({ id: "p", range: { lower: 0, upper: 10 }, liquidity: c.liquidity });
    for (const [checkpoint, growth_delta_x128] of c.steps) accrueFees(p, { checkpoint, growth_delta_x128 });
    for (const x of c.removals) removeLiquidity(p, x);
    const seen = new Set();
    const answers = c.collections.map(([receipt_id, amount]) => { if (seen.has(receipt_id)) return "replayed"; const o = collect(p, { amount, receipt_id }); if (!o.refused) seen.add(receipt_id); return o.refused ?? "collected"; });
    for (const id of seen) collect(p, { amount: "1", receipt_id: id }); // replays change nothing
    const split = p.receivable.split === "unknown" ? "unknown" : { principal: String(p.receivable.split.principal), fees: String(p.receivable.split.fees) };
    return { c, o: { fees_raw: String(p.fees_raw), income: String(p.income), answers, receivable: String(p.receivable.amount), received: String(p.received), split } };
  }).filter(({ c, o }) => o.income !== c.fees_raw || !["fees_raw", "answers", "receivable", "received", "split"].every((k) => same(o[k], c[k])));
  check(`${oracle.lp.length} positions match the independent reference exactly`, !bad.length, bad[0]);
  const read = { position: "a", block: 100, response_complete: true, amounts: { Y: "360" } };
  const total = (reads) => portfolioTotal({ positions: ["a"], canonical_block: 100, prices: { Y: "1" }, reads });
  check("a position read twice blocks and is never added twice", total([read, read]).blocked?.[0].reason === "repeated_read", total([read, read]));
  check("a read of a position that is not listed blocks", total([read, { ...read, position: "z" }]).blocked?.[0].reason === "unlisted_position");
  const p = openPosition({ id: "p", range: { lower: 0, upper: 10 }, liquidity: "1024" });
  removeLiquidity(p, { principal: "100", fees: "7" });
  check("negative growth, amounts and prices are refused and change nothing", refused(() => accrueFees(p, { checkpoint: "c", growth_delta_x128: "-1" })) && refused(() => collect(p, { amount: "-5", receipt_id: "r" }))
    && refused(() => removeLiquidity(p, { principal: "-1", fees: "0" })) && refused(() => total([{ ...read, amounts: { Y: "-1" } }])) && String(p.receivable.amount) === "107" && p.fees_raw === 0n);
  // A refusal does not use up the checkpoint.
  const f = openPosition({ id: "f", range: { lower: 0, upper: 10 }, liquidity: "1024" });
  refused(() => accrueFees(f, { checkpoint: "c", growth_delta_x128: "-1" }));
  accrueFees(f, { checkpoint: "c", growth_delta_x128: String(1n << 119n) });
  check("a refused checkpoint can still be credited", f.fees_raw === 2n);
  const o = rangeStatus({ range: { lower: 0, upper: 10 }, amounts: { Y: "240" } });
  check("without a tick, whether it earns is not known", o.in_range === null && o.earning === null && o.fee_accrual_assumed === false && o.inventory.Y === "240", o);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
