// Risk R3 (#762): single-market liquidation journal on the issue's synthetic
// fixture, checked against an independent reference written here with plain
// [numerator, denominator] BigInt pairs (no shared code with the module).
import {
  Q, openJournal, applyLiquidation, seizure, eligibility, healthFactor, swapExactIn, evaluateSale, report, inputHash,
} from "../worker/lib/risk/liquidation-journal.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const is = (x, s) => String(x) === s;

/* ---------- independent reference (plain fractions) ---------- */
const R = {
  g: (a, b) => { a = a < 0n ? -a : a; while (b) [a, b] = [b, a % b]; return a; },
  n: ([a, b]) => { const g = R.g(a, b); return [a / g, b / g]; },
  add: (x, y) => R.n([x[0] * y[1] + y[0] * x[1], x[1] * y[1]]),
  sub: (x, y) => R.n([x[0] * y[1] - y[0] * x[1], x[1] * y[1]]),
  mul: (x, y) => R.n([x[0] * y[0], x[1] * y[1]]),
  div: (x, y) => R.n([x[0] * y[1], x[1] * y[0]]),
  s: ([a, b]) => (b === 1n ? `${a}` : `${a}/${b}`),
};
const F = (a, b = 1n) => R.n([BigInt(a), BigInt(b)]);
function reference() {
  // collateral 10 @ 90, debt 800, LT 0.8, bonus 0.1, treasury 0.2 of bonus, repay 400
  const C = F(10), P = F(90), Dt = F(800), LT = F(8, 10), B = F(1, 10), T = F(2, 10), rep = F(400);
  const hf0 = R.div(R.mul(R.mul(C, P), LT), Dt);
  const bonusUnits = R.div(R.mul(rep, B), P);
  const treasury = R.mul(bonusUnits, T);
  const seized = R.div(R.mul(rep, R.add(F(1), B)), P);
  const liq = R.sub(seized, treasury);
  const C1 = R.sub(C, seized), D1 = R.sub(Dt, rep);
  const hf1 = R.div(R.mul(R.mul(C1, P), LT), D1);
  // pool 100 collateral by 9000 debt units, no fee: out = y·a/(x+a)
  const sell = (x, y, a) => { const out = R.div(R.mul(y, a), R.add(x, a)); return { out, x: R.add(x, a), y: R.sub(y, out) }; };
  const s1 = sell(F(100), F(9000), liq);
  const s2 = sell(s1.x, s1.y, liq);
  return { hf0, treasury, liq, C1, D1, hf1, out1: s1.out, out2: s2.out, total: R.add(s1.out, s2.out) };
}
const REF = reference();

/* ---------- the fixture ---------- */
const RULE = { version: "toy-lending@1 (synthetic)", close_factor: "0.5", liquidation_threshold: "0.8", bonus: "0.1", treasury_share_of_bonus: "0.2" };
const POS = { collateral: "10", debt: "800", price: "90" };
const POOL = { x: "100", y: "9000", fee: "0" };

{
  const j0 = openJournal(POS, RULE);
  check("HF starts at 0.90", is(healthFactor(j0.position, RULE), "9/10") && is(healthFactor(j0.position, RULE), R.s(REF.hf0)));
  const e = eligibility(j0.position, RULE, "400");
  check("repayment 400 is eligible under the 50% cap (cap 400)", e.eligible && is(e.cap, "400"));
  check("repayment 401 exceeds the close factor", eligibility(j0.position, RULE, "401").reason === "repay_exceeds_close_factor");
  const s = seizure(j0.position, RULE, "400");
  check("4.8 collateral to the liquidator", is(s.liquidator, "24/5") && is(s.liquidator, R.s(REF.liq)));
  check("4/45 collateral to treasury", is(s.treasury, "4/45") && is(s.treasury, R.s(REF.treasury)));
  const r = applyLiquidation(j0, { id: "evt_liq_1", repay: "400" });
  check("leaves 46/9 collateral and 400 live debt", r.outcome === "executed" && is(r.journal.position.collateral, "46/9") && is(r.journal.position.debt, "400") &&
    is(r.journal.position.collateral, R.s(REF.C1)) && is(r.journal.position.debt, R.s(REF.D1)));
  check("post-event HF is 0.92", is(r.hf_after, "23/25") && is(r.hf_after, R.s(REF.hf1)));
  check("journal entries conserve collateral (liquidator + treasury = borrower's loss)",
    r.journal.entries.filter((x) => x.unit === "collateral").reduce((a, x) => a.add(x.amount), Q.of(0)).isZero());
  check("the input journal is not mutated", is(j0.position.debt, "800") && j0.applied.length === 0);
  const again = applyLiquidation(r.journal, { id: "evt_liq_1", repay: "400" });
  check("replaying the same event cannot debit twice", again.outcome === "duplicate" && again.journal === r.journal && is(again.journal.position.debt, "400"));
  const healthy = applyLiquidation(r.journal, { id: "evt_liq_2", repay: "100" });
  check("HF 0.92 is still below 1: a second, different event of 100 (new cap 200) executes; 201 exceeds the cap",
    healthy.outcome === "executed" && eligibility(r.journal.position, RULE, "201").reason === "repay_exceeds_close_factor", healthy);
}

/* ---------- sale feasibility on the toy pool ---------- */
{
  const sell = swapExactIn(POOL, "24/5");
  check("selling 4.8 into the fee-free 100 × 9,000 pool returns 54,000/131", is(sell.out, "54000/131") && is(sell.out, R.s(REF.out1)));
  const g10 = evaluateSale({ pool: POOL, amount: "24/5", repay: "400", gas: "10" });
  check("gas 10: positive profit, the sale is admitted; reserve repayment remains 400", g10.executed && g10.profit.cmp(0) > 0 && is(g10.profit, "290/131"), g10);
  const g15 = evaluateSale({ pool: POOL, amount: "24/5", repay: "400", gas: "15" });
  check("gas 15: rejected without mutating balances", !g15.executed && g15.reason === "unprofitable" && g15.pool === POOL && POOL.x === "100" && POOL.y === "9000");
  const j = openJournal(POS, RULE);
  const blocked = applyLiquidation(j, { id: "evt_liq_g15", repay: "400" }, { sale: g15 });
  check("an infeasible sale leaves the journal unchanged and the repayment unsettled", blocked.outcome === "not_executed" && blocked.journal === j);
  const rep = report(j, { requested: [{ id: "evt_liq_g15", repay: "400" }] });
  check("report: eligible 400, executed 0, unsettled 400 — reported separately", is(rep.eligible_repay.value, "400") && is(rep.executed_repay.value, "0") && is(rep.unsettled_repay.value, "400"));
  const nodepth = evaluateSale({ pool: { y: "9000" }, amount: "24/5", repay: "400", gas: "10" });
  check("missing depth withholds feasibility", nodepth.feasible === null && nodepth.reason === "depth_missing");
}

/* ---------- a second forced sale into depleted reserves ---------- */
{
  const first = swapExactIn(POOL, "24/5");
  const second = swapExactIn(first.pool, "24/5");
  const total = first.out.add(second.out);
  check("second sale uses depleted reserves: proceeds smaller than the first", second.out.cmp(first.out) < 0);
  check("total forced-sale proceeds ≈ 788.321168 and equal the reference exactly", total.toFixed(6) === "788.321168" && is(total, R.s(REF.total)), total.toFixed(6));
  check("the forced case is separate from the voluntary sale (voluntary = 54,000/131 alone)", !is(total, "54000/131"));
}

/* ---------- report: independent figures and withholding ---------- */
{
  const r = applyLiquidation(openJournal(POS, RULE), { id: "evt_liq_1", repay: "400" });
  const rep = report(r.journal, { requested: [{ id: "evt_liq_1", repay: "400" }] });
  check("report after execution: executed 400, unsettled 0, live debt 400", is(rep.executed_repay.value, "400") && is(rep.unsettled_repay.value, "0") && is(rep.live_debt.value, "400"));
  check("recognized deficit 0 (collateral 460 covers debt 400); verified coverage 23/20", is(rep.recognized_deficit.value, "0") && is(rep.verified_coverage.value, "23/20"));
  // Collateral worth 500 against debt 1,000, plus a bonus: a repayment of 500 would seize more than there is.
  const thin = openJournal({ collateral: "5", debt: "1000", price: "100" }, RULE), most = report(thin).eligible_repay.value;
  check("report: eligible repayment is what eligibility accepts, to the last unit, when collateral is short",
    most.cmp(Q.of("1000").mul(RULE.close_factor)) < 0 && eligibility(thin.position, RULE, most).eligible === true && eligibility(thin.position, RULE, most.add("1/1000000000")).reason === "insufficient_collateral", String(most));
  const asked = report(openJournal(POS, RULE), { requested: [{ id: "a", repay: "400" }, { id: "a", repay: "400" }, { id: "over", repay: "401" }] });
  check("report: a request sent twice counts once, and one above the close factor is not eligible", is(asked.unsettled_repay.value, "400"), String(asked.unsettled_repay.value));
  const noVer = report({ ...r.journal, rule: { ...RULE, version: undefined } });
  check("missing rule version withholds eligible, unsettled and HF — not executed or live debt",
    noVer.eligible_repay.withheld === "rule_version_missing" && noVer.unsettled_repay.withheld === "rule_version_missing" && noVer.health_factor.withheld === "rule_version_missing" &&
    noVer.live_debt.value != null);
  check("missing depth withholds feasibility in the report", report(r.journal, { depth_available: false }).feasible.withheld === "depth_missing");
  check("missing rule version also makes an event ineligible-unknown, not eligible", eligibility(POS, { ...RULE, version: "" }, "400").eligible === null);
  check("input hash is stable and changes with the inputs", inputHash(r.journal) === rep.input_hash && inputHash(openJournal(POS, RULE)) !== rep.input_hash && /^sha256:[0-9a-f]{64}$/.test(rep.input_hash));
  const deficit = report(openJournal({ collateral: "1", debt: "800", price: "90" }, RULE));
  check("a proven shortfall is a recognized deficit (800 − 90 = 710)", is(deficit.recognized_deficit.value, "710"));
}

/* ---------- smallest-unit boundaries: exact vs implementation rounding ---------- */
{
  // Raw units with 18 decimals: rounding the seized amount down to a whole raw
  // unit must never round in the liquidator's favour beyond one unit.
  const RAW = 10n ** 18n;
  const s = seizure({ collateral: "10", debt: "800", price: "90" }, RULE, "400");
  const exactRaw = s.liquidator.mul(String(RAW));
  const floorRaw = exactRaw.n / exactRaw.d;
  check("4.8 is exact in raw units (no rounding needed)", exactRaw.d === 1n && floorRaw === 48n * 10n ** 17n);
  const t = s.treasury.mul(String(RAW));
  const tFloor = t.n / t.d;
  check("4/45 in raw units rounds down by less than one unit, and the remainder is visible", t.d !== 1n && Q.of(String(tFloor)).cmp(t) < 0 && t.sub(String(tFloor)).cmp(1) < 0);
}

// Terms and inputs that cannot be right (#762): refused by name, never used.
{
  const refused = (fn, name) => { try { fn(); return false; } catch (e) { return e.message.includes(name); } };
  check("a rule whose terms no market can have is refused, and names the term", [["close_factor", "2"], ["close_factor", "0"], ["liquidation_threshold", "1.1"], ["bonus", "-0.1"], ["treasury_share_of_bonus", "3"], ["treasury_share_of_bonus", "-1"]].every(([k, v]) => refused(() => openJournal(POS, { ...RULE, [k]: v }), k)));
  check("so is a negative position; the ends of each range are allowed", ["collateral", "debt", "price"].every((k) => refused(() => openJournal({ ...POS, [k]: "-1" }, RULE), k)) && !!openJournal(POS, { ...RULE, close_factor: "1", liquidation_threshold: "1", bonus: "0", treasury_share_of_bonus: "1" }));
  const j = applyLiquidation(openJournal(POS, RULE), { id: "e1", repay: "100" }).journal;
  const same = applyLiquidation(j, { id: "e1", repay: "100.0" }), other = applyLiquidation(j, { id: "e1", repay: "200" });
  check("an applied id with another amount is a conflict, not a harmless repeat; neither changes the journal", same.outcome === "duplicate" && other.outcome === "conflicting_event" && same.journal === j && other.journal === j, [same.outcome, other.outcome]);
  check("an event without an id is refused, so two of them cannot pass as one", [undefined, "", 7].every((id) => refused(() => applyLiquidation(j, { id, repay: "10" }), "own id")));
  const ask = (...rows) => report(openJournal(POS, RULE), { requested: rows.map(([id, repay]) => ({ id, repay })) }).unsettled_repay;
  const both = [ask(["a", "100"], ["a", "300"], ["b", "50"]), ask(["a", "300"], ["a", "100"], ["b", "50"])];
  check("one id asked for with two amounts is listed and in no total, in either order", both.every((x) => is(x.value, "50") && x.conflicting_ids.join() === "a") && !("conflicting_ids" in ask(["a", "100"], ["a", "100"])), both.map((x) => String(x.value)));
  check("a gas cost below zero cannot make a sale pay", refused(() => evaluateSale({ pool: POOL, amount: "1", repay: "95", gas: "-20" }), "gas"));
  const zero = applyLiquidation(openJournal({ ...POS, price: "0" }, RULE), { id: "z", repay: "10" });
  check("at a price of zero nothing can be seized, and the whole debt is the deficit", zero.outcome === "ineligible" && zero.reason === "price_zero" && is(report(zero.journal).recognized_deficit.value, "800"), zero.reason);
}
// Random histories against the plain fractions above.
{
  let seed = 762, bad = null; const seen = {};
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const less = (a, b) => a[0] * b[1] < b[0] * a[1], one = F(1), str = (x) => R.s(x);
  for (let run = 0; run < 800 && !bad; run++) {
    const t = { close: F(1 + rnd(10), 10), lt: F(50 + rnd(51), 100), bonus: F(rnd(30), 100), share: F(rnd(11), 10) };
    let C = F(1 + rnd(50)), Dt = F(1 + rnd(3000)); const P = F(1 + rnd(100)), start = C; let taken = F(0);
    let j = openJournal({ collateral: str(C), debt: str(Dt), price: str(P) }, { version: "v", close_factor: str(t.close), liquidation_threshold: str(t.lt), bonus: str(t.bonus), treasury_share_of_bonus: str(t.share) });
    const done = new Map();
    for (let k = 0; k < 8 && !bad; k++) {
      const id = "e" + rnd(6), again = done.has(id) && rnd(2), rep = again ? done.get(id) : F(1 + rnd(900), 1 + rnd(3)), seized = R.div(R.mul(rep, R.add(one, t.bonus)), P);
      let want;
      if (done.has(id)) want = str(done.get(id)) === str(rep) ? "duplicate" : "conflicting_event";
      else {
        const healthy = Dt[0] === 0n || !less(R.mul(R.mul(C, P), t.lt), Dt);
        want = healthy || less(R.mul(Dt, t.close), rep) || less(C, seized) ? "ineligible" : "executed";
      }
      const got = applyLiquidation(j, { id, repay: str(rep) }); seen[want] = (seen[want] ?? 0) + 1; j = got.journal;
      if (want === "executed") { C = R.sub(C, seized); Dt = R.sub(Dt, rep); taken = R.add(taken, seized); done.set(id, rep); }
      const owed = R.sub(Dt, R.mul(C, P)), rp = report(j);
      if (got.outcome !== want || !is(j.position.collateral, str(C)) || !is(j.position.debt, str(Dt)) || Dt[0] < 0n || str(R.add(C, taken)) !== str(start) || !is(rp.recognized_deficit.value, owed[0] > 0n ? str(owed) : "0")) bad = { run, k, want, got: got.outcome, debt: str(Dt) };
    }
  }
  check(`800 random histories give the reference's outcome, balances and deficit (${Object.entries(seen).map(([k, n]) => `${n} ${k}`).join(", ")})`, !bad && ["executed", "ineligible", "duplicate", "conflicting_event"].every((k) => seen[k] > 50), bad ?? seen);
}

{
  // Overlapping requests on one debt.
  const bad = (fn, name) => { try { fn(); return false; } catch (e) { return e instanceof RangeError && e.message.includes(name); } };
  const rule = { version: "v", close_factor: "0.5", liquidation_threshold: "0.8", bonus: "0.05", treasury_share_of_bonus: "0" };
  const ask = (C, ...xs) => report(openJournal({ collateral: C, debt: "100", price: "1" }, rule), { requested: xs.map((repay, i) => ({ id: "r" + i, repay })) }).unsettled_repay;
  const three = ask("110", "50", "50", "50"), fits = ask("110", "20", "30"), over = ask("110", "20", "31"), thin = ask("63", "50", "20");
  check("three requests of 50 on a debt of 100 are never 150: the figure is withheld, with bounds", three.value === null && three.withheld === "competing_requests" && is(three.requested, "150") && is(three.at_least, "50") && is(three.at_most, "100"), three);
  check("requests that fit in one repayment still add up; one unit more and they compete", is(fits.value, "50") && !("at_most" in fits) && over.value === null && is(over.at_least, "31") && is(over.at_most, "51"), [fits, over]);
  check("too little collateral lowers the upper bound: 63 / 1.05 = 60", is(thin.at_most, "60") && is(thin.at_least, "50"), thin);
  const pool = (p, o = {}) => () => evaluateSale({ pool: { x: "100", y: "100", ...p }, amount: "10", repay: "1", ...o });
  check("a pool that cannot exist is refused, and the ends of the fee range hold", [{ x: "0" }, { x: "-5" }, { y: "-1" }, { y: "0" }].every((p) => bad(pool(p), "reserve")) && [{ fee: "2" }, { fee: "1" }, { fee: "-1" }].every((p) => bad(pool(p), "fee")) && pool({ fee: "0" })().executed === true);
  check("so is a sale of a negative amount or repayment", bad(pool({}, { amount: "-10" }), "amount") && bad(pool({}, { repay: "-50" }), "repay"));
  const j = openJournal({ collateral: "110", debt: "100", price: "1" }, rule), sale = { executed: true, amount: "52.5", proceeds: Q.of("60") };
  check("a journaled sale cannot carry a negative cost or proceeds", bad(() => applyLiquidation(j, { id: "a", repay: "50" }, { sale: { ...sale, gas: "-5" } }), "gas") && bad(() => applyLiquidation(j, { id: "a", repay: "50" }, { sale: { ...sale, swap_fee: "-1" } }), "swap_fee") && bad(() => applyLiquidation(j, { id: "a", repay: "50" }, { sale: { ...sale, proceeds: Q.of("-60") } }), "proceeds"));

  // Every order of the requests, executed for real, stays inside the bounds.
  let seed = 226, wrong = null, competing = 0, reached = 0; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const orders = (xs) => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r])));
  for (let run = 0; run < 600 && !wrong; run++) {
    const r = { version: "v", close_factor: `${1 + rnd(10)}/10`, liquidation_threshold: `${50 + rnd(50)}/100`, bonus: `${rnd(20)}/100`, treasury_share_of_bonus: "0" };
    const start = openJournal({ collateral: String(20 + rnd(100)), debt: String(20 + rnd(100)), price: "1" }, r);
    const events = Array.from({ length: 2 + rnd(3) }, (_, i) => ({ id: "e" + i, repay: String(1 + rnd(60)) }));
    const u = report(start, { requested: events }).unsettled_repay;
    // An order counts the events that could have run first; the figure is about those.
    const can = events.filter((e) => applyLiquidation(start, e).outcome === "executed");
    if (!can.length) { if (!is(u.value, "0")) wrong = { run, u }; continue; }
    const done = orders(can).map((o) => o.reduce((s, e) => { const x = applyLiquidation(s.j, e); return x.outcome === "executed" ? { j: x.journal, sum: s.sum.add(e.repay) } : s; }, { j: start, sum: Q.of(0) }).sum);
    const best = done.reduce((a, x) => a.max(x));
    if (u.value === null) { competing++; if (best.cmp(u.at_most) === 0) reached++; if (best.cmp(u.at_least) < 0 || best.cmp(u.at_most) > 0 || u.at_most.cmp(start.position.debt) > 0) wrong = { run, best: String(best), u }; }
    else if (best.cmp(u.value) > 0) wrong = { run, best: String(best), u };
  }
  check(`over random books, what the best order repays lies inside the bounds (${competing} competing, ${reached} reach the top)`, !wrong && competing > 100 && reached > 0, wrong);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
