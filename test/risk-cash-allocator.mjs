// Risk R7 (#766): restricted cash and shared liquidity, allocated once. Synthetic treasury.
import { allocate, exhaustiveCoverage, settledCashAt, localInstant, freezeDecision, measureOutcomes } from "../worker/lib/risk/cash-allocator.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
const H = (h) => new Date(Date.UTC(2026, 11, 1, 0) + h * 3.6e6).toISOString();
const bill = (r, id) => r.bills.find((b) => b.id === id);

// Case 1: payroll-only cash, unrestricted cash, a later receipt.
const case1 = {
  currency: "USD", settlement_tz: "UTC",
  sources: [
    { id: "cash_payroll", kind: "cash", amount: "50000", uses: ["payroll"] },
    { id: "cash_free", kind: "cash", amount: "60000" },
    { id: "rcpt_day4", kind: "receipt", amount: "30000", bank_credit_at: D(4) },
    { id: "rcpt_early", kind: "receipt", amount: "30000", bank_credit_at: D(2, 12), scenario: "early_receipt" },
  ],
  bills: [
    { id: "payroll", category: "payroll", amount: "80000", due_at: D(1, 17) },
    { id: "debt", category: "debt", amount: "60000", due_at: D(3, 17) },
  ],
};
{
  const r = allocate(case1);
  check("payroll 80k on day 1 is covered", bill(r, "payroll").shortfall === "0", r.bills);
  check("…using the 50k payroll-only cash first", bill(r, "payroll").sources.find((s) => s.id === "cash_payroll")?.amount === "50000");
  check("debt 60k on day 3 is short 30k", bill(r, "debt").shortfall === "30000", r.bills);
  check("the day-4 receipt does not cover a day-3 bill", !bill(r, "debt").sources.some((s) => s.id === "rcpt_day4"));
  const s = allocate(case1, { scenarios: ["early_receipt"] });
  check("a permitted receipt before the day-3 cutoff closes the gap only in its scenario", bill(s, "debt").shortfall === "0" && bill(r, "debt").shortfall === "30000");
  const ex = exhaustiveCoverage(case1);
  check("lexicographic coverage equals exhaustive enumeration (case 1)", ex.every((e) => bill(r, e.id).covered === e.covered), ex);
  const ex2 = exhaustiveCoverage(case1, { scenarios: ["early_receipt"] });
  check("…and with the early-receipt scenario", ex2.every((e) => bill(s, e.id).covered === e.covered), ex2);
  const used = new Map();
  for (const b of r.bills) for (const x of b.sources) used.set(x.id, (used.get(x.id) || 0) + Number(x.amount));
  check("no source is spent twice", used.get("cash_free") <= 60000 && used.get("cash_payroll") <= 50000, [...used]);
  const flipped = allocate(case1, { priority: { version: "priority/debt-first", order: ["debt", "payroll"] } });
  check("changing priority moves the shortfall: debt-first covers debt, payroll short 30k",
    bill(flipped, "debt").shortfall === "0" && bill(flipped, "payroll").shortfall === "30000" && flipped.priority_version === "priority/debt-first", flipped.bills);
  const exF = exhaustiveCoverage(case1, { priority: { order: ["debt", "payroll"] } });
  check("…which also matches exhaustive enumeration", exF.every((e) => bill(flipped, e.id).covered === e.covered), exF);
}

// Case 2: cash, two claims securing a nonrenewable facility, one bill.
const case2 = (over = {}) => ({
  currency: "USD",
  sources: [
    { id: "cash", kind: "cash", amount: "20000" },
    { id: "claim_A", kind: "claim", reviewed: true, amount: "50000", available_at: H(6) },
    { id: "claim_B", kind: "claim", reviewed: true, amount: "50000", available_at: over.b_at ?? H(18) },
    { id: "facility", kind: "facility", limit: over.limit === undefined ? "60000" : over.limit, secured_by: ["claim_A", "claim_B"], available_at: H(0) },
  ],
  bills: [{ id: "bill_100k", category: "ops", amount: "100000", due_at: H(24) }],
});
{
  const r = allocate(case2());
  check("20k cash + 60k facility against 100k → shortfall 20k (claims repay the facility; never counted twice)", r.bills[0].shortfall === "20000", r);
  check("the claims are excluded as pledged_to_facility", r.excluded_sources.filter((x) => x.reason === "pledged_to_facility").length === 2);
  const late = allocate(case2({ b_at: H(30) }));
  check("delaying claim B beyond the deadline → shortfall 30k", late.bills[0].shortfall === "30000", late.bills);
  const unk = allocate(case2({ limit: null }));
  check("unknown facility capacity → gap range 0–80k", unk.bills[0].shortfall_range.low === "0" && unk.bills[0].shortfall_range.high === "80000" && unk.bills[0].status === "unresolved_bound", unk.bills);
  const zero = allocate(case2({ limit: "0" }));
  check("observed zero capacity → gap 80k", zero.bills[0].shortfall === "80000" && zero.bills[0].shortfall_range.low === "80000");
}

// Case 3: provider completion is not bank credit; time zones, fees, ineligible recipients.
{
  const src = [{ id: "rcpt", kind: "receipt", amount: "10000", provider_complete_at: H(9), bank_credit_at: H(16) }];
  check("provider complete at h9, bank credit at h16 → zero settled bank cash at h12", settledCashAt(src, H(12)) === "0");
  check("…and 10k at h16", settledCashAt(src, H(16)) === "10000");
  check("a receipt with only provider completion is never settled", settledCashAt([{ id: "r", kind: "receipt", amount: "5", provider_complete_at: H(1) }], H(100)) === "0");
  const r = allocate({ currency: "USD", sources: src, bills: [{ id: "b", category: "ops", amount: "10000", due_at: H(12) }] });
  check("so a h12 bill is not covered by it", r.bills[0].shortfall === "10000");
  // Same instant in two offsets → same answer.
  const a = allocate({ currency: "USD", sources: src, bills: [{ id: "b", category: "ops", amount: "10000", due_at: "2026-12-01T16:00:00+00:00" }] });
  const b = allocate({ currency: "USD", sources: src, bills: [{ id: "b", category: "ops", amount: "10000", due_at: "2026-12-01T11:00:00-05:00" }] });
  check("the same cutoff written in two time zones gives the same result", a.bills[0].shortfall === "0" && b.bills[0].shortfall === "0");
  // DST: 17:00 New York cutoff on the US spring-forward day.
  check("17:00 New York before DST (2026-03-07) = 22:00Z", localInstant("2026-03-07", "17:00", "America/New_York") === "2026-03-07T22:00:00.000Z");
  check("17:00 New York after DST (2026-03-09) = 21:00Z", localInstant("2026-03-09", "17:00", "America/New_York") === "2026-03-09T21:00:00.000Z");
  const dst = { currency: "USD", settlement_tz: "America/New_York",
    sources: [{ id: "r", kind: "receipt", amount: "1000", bank_credit_at: "2026-03-09T21:30:00Z" }],
    bills: [{ id: "b", category: "ops", amount: "1000", due_at: localInstant("2026-03-09", "17:00", "America/New_York") }] };
  check("a 21:30Z credit misses a 17:00 New York cutoff after DST", allocate(dst).bills[0].shortfall === "1000");
  const fee = allocate({ currency: "USD", sources: [{ id: "r", kind: "receipt", amount: "1000", fee: "15", bank_credit_at: H(1) }], bills: [{ id: "b", category: "ops", amount: "1000", due_at: H(2) }] });
  check("fees reduce the usable receipt: 1,000 less 15 leaves a 15 gap", fee.bills[0].shortfall === "15");
  const inel = allocate({ currency: "USD", sources: [{ id: "c", kind: "cash", amount: "500" }],
    bills: [{ id: "x", category: "ops", amount: "500", due_at: H(1), beneficiary_eligible: false }, { id: "y", category: "ops", amount: "500", due_at: H(2) }] });
  check("an explicitly ineligible recipient is excluded with a reason, and its cash goes to the next bill",
    inel.excluded_bills[0]?.reason === "recipient_ineligible" && inel.bills.length === 1 && inel.bills[0].shortfall === "0");
}

// Frozen predictions measured at maturity.
{
  const r = allocate(case1);
  const f = freezeDecision(r, { decided_at: D(1) });
  let threw = false; try { f.predictions[0].status = "x"; } catch { threw = true; }
  check("the decision record is immutable", Object.isFrozen(f.predictions[0]) && (threw || f.predictions[0].status !== "x"));
  const m = measureOutcomes(f, { payroll: { status: "short", due_at: D(1, 17) }, debt: { status: "unresolved" } });
  check("false coverage and unresolved are counted separately", m.false_coverage.join() === "payroll" && m.unresolved.join() === "debt");
  const m2 = measureOutcomes(f, { payroll: { status: "paid", paid_at: D(1, 20), due_at: D(1, 17) }, debt: { status: "short", due_at: D(3, 17) } });
  check("late settlement is its own count; a predicted shortfall that was short is correct", m2.late_settlement.join() === "payroll" && m2.correct.join() === "debt" && m2.false_coverage.length === 0);
}
// Inputs that cannot be read (#783): never counted as money, never dropped from what is owed.
{
  const bills = (o = {}) => [{ id: "payroll", category: "payroll", amount: "100", due_at: D(1, 17), ...o }];
  const one = (s, b = bills()) => allocate({ currency: "USD", sources: [{ id: "s", kind: "cash", amount: "100", ...s }], bills: b });
  const refused = (s, reason) => { const r = one(s); return bill(r, "payroll").shortfall === "100" && bill(r, "payroll").status === "short" && r.excluded_sources.length === 1 && r.excluded_sources[0].reason === reason; };
  check("a receipt whose bank credit date reads 'pending' is not settled cash", refused({ kind: "receipt", bank_credit_at: "pending" }, "invalid_date"));
  check("a source with an unreadable date pays nothing", refused({ available_at: "next week" }, "invalid_date"));
  check("a negative fee, a negative amount and a reversed range pay nothing",
    refused({ amount: "50", fee: "-50" }, "invalid_amount") && refused({ amount: "-5" }, "invalid_amount") && refused({ amount: { low: "100", high: "0" } }, "invalid_amount") && refused({ amount: "a lot" }, "invalid_amount"));
  check("a source stated in another currency pays nothing; the same currency still pays", refused({ currency: "JPY" }, "other_currency") && bill(one({ currency: "USD" }), "payroll").shortfall === "0");
  const both = allocate({ currency: "USD", sources: [{ id: "s", kind: "cash", amount: "100" }, { id: "s", kind: "cash", amount: "x" }], bills: bills() });
  check("a second, readable listing of the same source does not rescue it", bill(both, "payroll").shortfall === "100" && both.excluded_sources.length === 1, both.excluded_sources);
  const throws = (b) => { try { one({}, b); return null; } catch (e) { return e.message; } };
  check("a bill with no due date, an unreadable one or an unreadable amount refuses the calendar and names the bill",
    [{ due_at: undefined }, { due_at: "soon" }, { cutoff_at: "soon" }, { amount: "-5" }, { amount: null }].every((o) => /^bill payroll: /.test(throws(bills(o)))));
  check("two bills with one id refuse the calendar", /own id/.test(throws([...bills(), ...bills()])));
  check("a known range and an unknown amount are still allowed", bill(one({ amount: { low: "0", high: "100" } }), "payroll").status === "unresolved_bound" && one({ amount: null }).excluded_sources.length === 0);
}
// Shared resources and repeated ids (#766): never counted twice, never order-dependent.
{
  const debt = (amount) => [{ id: "debt", category: "debt", amount, due_at: D(3, 17) }];
  const route = (id, amount = "30000") => ({ id, kind: "cash", amount, resource_id: "queue_1" });
  const base = { currency: "USD", settlement_tz: "UTC", sources: [route("route_a"), route("route_b")], bills: debt("60000"), resources: { queue_1: { cap: "30000" } } };
  const r = allocate(base);
  check("two routes on one 30k queue cover 30k, and neither route shows money left", bill(r, "debt").covered === "30000" && r.remaining.every((x) => x.amount === "0"), [r.bills, r.remaining]);
  const part = allocate({ ...base, bills: debt("10000") });
  check("with 10k used, no route shows more than the 20k the queue has left", part.remaining.every((x) => Number(x.amount) <= 20000) && part.shared_resources[0].used === "10000", part.remaining);
  const cash = (amount) => ({ id: "cash_x", kind: "cash", amount });
  const both = [[cash("10000"), cash("50000")], [cash("50000"), cash("10000")]].map((sources) => allocate({ ...base, sources, resources: undefined }));
  check("one id listed with two amounts is refused in either order", both.every((x) => bill(x, "debt").covered === "0" && x.excluded_sources.length === 1 && x.excluded_sources[0].reason === "conflicting_source_id"), both.map((x) => x.excluded_sources));
  const same = allocate({ ...base, sources: [cash("50000"), { amount: "50000", kind: "cash", id: "cash_x" }], resources: undefined });
  check("the same listing repeated counts once", bill(same, "debt").covered === "50000" && same.excluded_sources[0]?.reason === "duplicate_source_id", same.excluded_sources);
}
// Facilities: a claim backs one loan once, and only the bills it falls due in time for.
{
  const claim = (id, amount, at, over = {}) => ({ id, kind: "claim", reviewed: true, amount, available_at: at, ...over });
  const fac = (id, secured_by, limit = "500", over = {}) => ({ id, kind: "facility", limit, secured_by, ...over });
  const due = (id, amount, day) => ({ id, category: "ops", amount, due_at: D(day, 17) });
  const run = (sources, bills) => allocate({ currency: "USD", sources, bills });
  const covered = (r) => r.bills.map((b) => b.covered).join();
  const early = run([claim("c1", "100", D(1)), claim("c2", "200", D(9)), fac("f", ["c1", "c2"])], [due("b1", "100", 2), due("b2", "100", 2), due("b3", "100", 10)]);
  check("two early bills share the one claim due by then; the later claim pays only the later bill", covered(early) === "100,0,100", early.bills);
  check("a claim named twice by one facility backs it once", covered(run([claim("c", "100", D(1)), fac("f", ["c", "c"])], [due("b", "200", 5)])) === "100");
  const two = [["f1", "f2"], ["f2", "f1"]].map((ids) => run([...ids.map((id) => fac(id, ["c"])), claim("c", "100", D(1))], [due("b", "200", 5)]));
  check("a claim pledged to two facilities backs neither, and says so", two.every((r) => covered(r) === "0" && r.excluded_sources[0].reason === "pledged_to_several_facilities"), two.map((r) => r.excluded_sources));
  const un = run([claim("c", "100", D(1), { reviewed: false }), fac("f", ["c"])], [due("b", "100", 5)]);
  check("an unreviewed claim cannot back a facility", covered(un) === "0" && un.excluded_sources[0].reason === "unreviewed_claim", un);
  check("nor can a claim listed with two amounts", covered(run([claim("c", "100", D(1)), claim("c", "900", D(1)), fac("f", ["c"])], [due("b", "100", 5)])) === "0");
  const range = run([claim("c", { low: "50", high: "100" }, D(1)), fac("f", ["c"])], [due("b", "100", 5)]).bills[0];
  check("a claim known only as a range gives the bill a range", range.shortfall_range.low === "0" && range.shortfall_range.high === "50" && range.status === "unresolved_bound", range);
  const unk = run([{ id: "x", kind: "cash", amount: null }], [due("b", "100", 5)]).bills[0];
  check("an unknown cash amount leaves the gap unresolved between nothing and all of it, not certain", unk.shortfall_range.low === "0" && unk.shortfall_range.high === "100" && unk.status === "unresolved_bound", unk);
}

// Independent oracle. What a set of bills can draw is, for each shared pool, the
// lesser of its cap and its members' amounts; for each facility, the lesser of
// its limit and the claims due in time. Coverage is feasible exactly when no set
// of bills needs more than it can draw, so the best cover of the next bill is
// the tightest of those limits. No flow algorithm is involved.
{
  let seed = 766;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const pick = (xs) => xs[rnd(xs.length)];
  let bad = null, facilities = 0, tight = 0;
  for (let run = 0; run < 600 && !bad; run++) {
    const sources = [], pool = 20 + rnd(80), cats = ["ops", "payroll"];
    for (let i = 0; i < 1 + rnd(4); i++) sources.push({ id: `s${i}`, kind: "cash", amount: String(rnd(90)), available_at: D(1 + rnd(5)), ...(rnd(3) ? {} : { uses: [pick(cats)] }), ...(rnd(3) ? {} : { resource_id: "q" }) });
    for (let f = 0; f < rnd(3); f++) {
      const ids = Array.from({ length: 1 + rnd(3) }, (_, k) => `c${f}${k}`);
      for (const id of ids) sources.push({ id, kind: "claim", reviewed: true, amount: String(rnd(90)), available_at: D(1 + rnd(6)) });
      sources.push({ id: `f${f}`, kind: "facility", limit: String(rnd(150)), secured_by: ids, ...(rnd(3) ? {} : { uses: [pick(cats)] }), ...(rnd(4) ? {} : { resource_id: "q" }) }); facilities++;
    }
    const bills = Array.from({ length: 1 + rnd(4) }, (_, i) => ({ id: `b${i}`, category: pick(cats), amount: String(1 + rnd(120)), due_at: D(1 + rnd(7), 17) }));
    const got = allocate({ currency: "USD", sources: [...sources].sort(() => rnd(3) - 1), bills, resources: { q: { cap: String(pool) } } });
    const ordered = [...bills].sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at) || (a.id < b.id ? -1 : 1));
    const serves = (s, b) => (!s.uses || s.uses.includes(b.category)) && (!s.available_at || Date.parse(s.available_at) <= Date.parse(b.due_at));
    const draw = (set) => {
      let free = 0, shared = 0;
      for (const s of sources) {
        if (s.kind === "claim") continue;
        const amount = s.kind === "cash" ? (set.some((b) => serves(s, b)) ? Number(s.amount) : 0)
          : Math.min(Number(s.limit), s.secured_by.map((id) => sources.find((c) => c.id === id)).filter((c) => set.some((b) => serves(s, b) && serves(c, b))).reduce((a, c) => a + Number(c.amount), 0));
        if (s.resource_id) shared += amount; else free += amount;
      }
      return free + Math.min(pool, shared);
    };
    const want = [];
    ordered.forEach((b, j) => {
      let best = Number(b.amount);
      for (let mask = 0; mask < 1 << j; mask++) {
        const prior = want.map((_, k) => k).filter((k) => mask & (1 << k));
        best = Math.min(best, draw([...prior.map((k) => ordered[k]), b]) - prior.reduce((a, k) => a + want[k], 0));
      }
      if (best < Number(b.amount)) tight++;
      want.push(best);
    });
    if (got.bills.some((b, j) => b.id !== ordered[j].id || Number(b.covered) !== want[j] || b.sources.reduce((a, x) => a + Number(x.amount), 0) !== want[j])) bad = { run, want, got: got.bills, sources, bills };
  }
  check(`coverage equals the independent formula in 600 generated treasuries (${facilities} facilities, ${tight} short bills)`, !bad, bad);
}
// Unknown amounts behind a shared limit (#766, #829): more of one can leave a later bill with less.
{
  const bills = [{ id: "b1", category: "ops", amount: "50", due_at: D(2, 17) }, { id: "b2", category: "payroll", amount: "50", due_at: D(5, 17) }];
  const claim = (id, amount, o = {}) => ({ id, kind: "claim", reviewed: true, amount, available_at: D(1), ...o });
  const some = { low: "0", high: "50" }, all = (r) => r.bills.map((b) => [b.status, b.shortfall_range.low, b.shortfall_range.high].join());
  const queue = allocate({ currency: "USD", bills, resources: { q: { cap: "50" } }, sources: [claim("a", some, { uses: ["ops"], resource_id: "q" }), claim("b", "50", { uses: ["payroll"], resource_id: "q" })] });
  check("an unknown source on a shared queue may use up the queue: the later bill is not covered", all(queue).join(" ") === "unresolved_bound,0,50 unresolved_bound,0,50", queue.bills);
  const loan = allocate({ currency: "USD", bills, sources: [{ id: "f", kind: "facility", limit: "50", secured_by: ["c1", "c2"] }, claim("c1", some), claim("c2", "50", { available_at: D(4) })] });
  check("the same for an unknown claim behind a facility's limit", all(loan).join(" ") === "unresolved_bound,0,50 unresolved_bound,0,50", loan.bills);
  // No declared cap: the resource is as large as its largest member, so the worst value is in the middle of the range.
  const small = bills.map((b) => ({ ...b, amount: "5" })), to10 = { low: "0", high: "10" }, five = claim("b", "5", { uses: ["payroll"], resource_id: "q" }), second = (sources) => { const x = allocate({ currency: "USD", bills: small, sources }); return [all(x)[1], x.range_not_narrowed === true].join(); };
  check("with no declared cap the worst case can lie between the ends, also net of a fee", second([claim("a", to10, { uses: ["ops"], resource_id: "q" }), five]) === "unresolved_bound,0,5,false" && second([claim("a", { low: "2", high: "12" }, { uses: ["ops"], resource_id: "q", fee: "2" }), five]) === "unresolved_bound,0,5,false", second([claim("a", { low: "2", high: "12" }, { uses: ["ops"], resource_id: "q", fee: "2" }), five]));
  const via = (limit, amount) => [{ id: "f", kind: "facility", limit, secured_by: ["c"], uses: ["ops"], resource_id: "q" }, claim("c", amount), five];
  check("a facility on such a resource, with its limit, its claim or another member unknown, is not promised cover",
    [via(to10, "10"), via("10", to10), [claim("a", to10, { uses: ["ops"], resource_id: "q" }), { id: "f", kind: "facility", limit: "100", secured_by: ["c"], uses: ["payroll"], resource_id: "q" }, claim("c", "5")]].every((x) => second(x) === "unresolved_bound,0,5,true"));
  const plan = allocate({ currency: "USD", bills, sources: [{ id: "c", kind: "cash", amount: "100", scenario: "raise" }] }, { scenarios: ["raise"] });
  check("cash that exists only in a scenario is conditional, never settled", plan.bills.every((b) => b.status === "covered_conditional"), plan.bills);
  const many = allocate({ currency: "USD", bills, resources: { q: { cap: "50" } }, sources: Array.from({ length: 9 }, (_, i) => claim("a" + i, some, { resource_id: "q", ...(i ? {} : { uses: ["ops"] }) })) });
  check("with more unknown amounts than can be tried, nothing is promised and the result says so", many.range_not_narrowed === true && all(many).join(" ") === "unresolved_bound,0,50 unresolved_bound,0,50" && !("range_not_narrowed" in queue), many);
}
// Every whole value of every unknown amount, tried one by one with the formula above in place of the allocator.
{
  let seed = 829, bad = null, against = 0, open = 0, wide = 0;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const pick = (xs) => xs[rnd(xs.length)], cats = ["ops", "payroll"];
  const cover = (sources, bills, declared) => {
    const serves = (s, b) => (!s.uses || s.uses.includes(b.category)) && (!s.available_at || Date.parse(s.available_at) <= Date.parse(b.due_at));
    const backs = (f) => f.secured_by.map((id) => sources.find((c) => c.id === id));
    const size = (s) => (s.kind === "facility" ? Math.min(s.limit, backs(s).reduce((a, c) => a + c.amount, 0)) : s.amount);
    const pool = declared ?? Math.max(0, ...sources.filter((s) => s.resource_id).map(size));
    const draw = (set) => {
      let free = 0, shared = 0;
      for (const s of sources) {
        if (s.kind === "claim") continue;
        const x = s.kind === "cash" ? (set.some((b) => serves(s, b)) ? s.amount : 0) : Math.min(s.limit, backs(s).filter((c) => set.some((b) => serves(s, b) && serves(c, b))).reduce((a, c) => a + c.amount, 0));
        if (s.resource_id) shared += x; else free += x;
      }
      return free + Math.min(pool, shared);
    };
    const got = [];
    bills.forEach((b, j) => {
      let best = b.amount;
      for (let mask = 0; mask < 1 << j; mask++) { const prior = got.map((_, k) => k).filter((k) => mask & (1 << k)); best = Math.min(best, draw([...prior.map((k) => bills[k]), b]) - prior.reduce((a, k) => a + got[k], 0)); }
      got.push(best);
    });
    return got;
  };
  for (let run = 0; run < 1200 && !bad; run++) {
    const range = (n) => { const low = rnd(n); return rnd(2) ? low : { low, high: low + 1 + rnd(7) }; };
    const sources = [], declared = rnd(2) ? 1 + rnd(12) : null;
    for (let i = 0; i < 1 + rnd(3); i++) sources.push({ id: `s${i}`, kind: "cash", amount: range(8), available_at: D(1 + rnd(4)), ...(rnd(2) ? { uses: [pick(cats)] } : {}), ...(rnd(2) ? { resource_id: "q" } : {}) });
    if (rnd(2)) {
      for (const id of ["c0", "c1"]) sources.push({ id, kind: "claim", reviewed: true, amount: range(8), available_at: D(1 + rnd(5)) });
      sources.push({ id: "f", kind: "facility", limit: range(12), secured_by: ["c0", "c1"], ...(rnd(3) ? {} : { uses: [pick(cats)] }), ...(rnd(3) ? {} : { resource_id: "q" }) });
    }
    const field = (s) => (s.kind === "facility" ? "limit" : "amount"), unknown = sources.filter((s) => typeof s[field(s)] === "object");
    if (unknown.length > 3) continue;
    const bills = Array.from({ length: 1 + rnd(3) }, (_, i) => ({ id: `b${i}`, category: pick(cats), amount: 1 + rnd(12), due_at: D(1 + rnd(5), 17) })).sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at) || (a.id < b.id ? -1 : 1));
    const text = (v) => (typeof v === "object" ? { low: String(v.low), high: String(v.high) } : String(v));
    const got = allocate({ currency: "USD", sources: sources.map((s) => ({ ...s, [field(s)]: text(s[field(s)]) })), bills: bills.map((b) => ({ ...b, amount: String(b.amount) })), ...(declared ? { resources: { q: { cap: String(declared) } } } : {}) });
    let cases = [sources];
    for (const u of unknown) { const { low, high } = u[field(u)]; cases = cases.flatMap((c) => Array.from({ length: high - low + 1 }, (_, k) => c.map((s) => (s.id === u.id ? { ...s, [field(s)]: low + k } : s)))); }
    const seen = cases.map((c) => cover(c, bills, declared));
    bills.forEach((b, j) => {
      const xs = seen.map((x) => b.amount - x[j]), low = Math.min(...xs), high = Math.max(...xs), row = got.bills[j], r = row.shortfall_range;
      if (high > low) open++;
      if (high > Number(row.shortfall)) against++;
      const fits = got.range_not_narrowed ? Number(r.low) <= low && Number(r.high) >= high : Number(r.low) === low && Number(r.high) === high;
      const status = Number(r.high) === 0 ? row.status.startsWith("covered") : row.status === (Number(r.low) === 0 ? "unresolved_bound" : "short");
      if (row.id !== b.id || !fits || !status || !xs.includes(Number(row.shortfall))) bad = { run, bill: b.id, low, high, row, sources, bills, declared };
    });
    if (got.range_not_narrowed) wide++;
  }
  check(`the range is exactly what trying every value gives (${open} open bills, ${against} worse than the low-end allocation, ${wide} not narrowed)`, !bad && open > 300 && against > 10, bad);
}
{
  // A shared limit that is itself a range, against every whole value of it.
  let seed = 520, bad = null, open = 0; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  for (let run = 0; run < 500 && !bad; run++) {
    const sources = Array.from({ length: 2 + rnd(2) }, (_, i) => ({ id: `s${i}`, kind: "cash", amount: rnd(3) ? String(rnd(8)) : { low: String(rnd(3)), high: String(3 + rnd(5)) }, available_at: D(1 + rnd(4)), ...(rnd(3) ? { resource_id: "q" } : {}) }));
    const bills = Array.from({ length: 1 + rnd(3) }, (_, i) => ({ id: `b${i}`, category: "a", amount: String(1 + rnd(9)), due_at: D(1 + rnd(5), 17) }));
    const low = rnd(6), high = low + rnd(6), book = (cap) => ({ currency: "USD", sources, bills, resources: { q: { cap } } });
    const got = allocate(book({ low: String(low), high: String(high) })), each = Array.from({ length: high - low + 1 }, (_, k) => allocate(book(String(low + k))));
    got.bills.forEach((b, j) => {
      const l = Math.min(...each.map((x) => Number(x.bills[j].shortfall_range.low))), h = Math.max(...each.map((x) => Number(x.bills[j].shortfall_range.high)));
      if (h > l) open++;
      if (Number(b.shortfall_range.low) !== l || Number(b.shortfall_range.high) !== h) bad = { run, b, l, h };
    });
  }
  check(`a shared limit given as a range covers every value of it (${open} open bills)`, !bad && open > 100, bad);
  const one = { currency: "USD", sources: [{ id: "a", kind: "cash", amount: "10", resource_id: "q" }, { id: "b", kind: "cash", amount: "2" }], bills: [{ id: "x", category: "a", amount: "5", due_at: D(2) }] };
  const refused = ["-3", "many", { low: "5", high: "1" }, { low: "1" }].map((cap) => allocate({ ...one, resources: { q: { cap } } }));
  check("a shared limit that is negative, unreadable or crossed pays nothing, and says so", refused.every((r) => r.bills[0].covered === "2" && r.excluded_sources[0].id === "a" && r.excluded_sources[0].reason === "invalid_resource_cap" && !r.shared_resources.length), refused[0]);
  const cash = (...xs) => settledCashAt(xs.map((x) => ({ kind: "cash", ...x })), D(5));
  check("settled cash: a repeat counts once, two different listings count as nothing", cash({ id: "a", amount: "10" }, { amount: "10", id: "a" }, { id: "b", amount: "1" }) === "11" && cash({ id: "a", amount: "10" }, { id: "a", amount: "9" }, { id: "b", amount: "1" }) === "1");
  check("settled cash: a fee stays with its source; an unknown amount counts at its low end", cash({ id: "a", amount: "1", fee: "5" }, { id: "b", amount: "10" }) === "10" && cash({ id: "a", amount: null }, { id: "b", amount: { low: "3", high: "9" }, fee: "1" }) === "2");
  check("settled cash: an unreadable date or amount counts as nothing", cash({ id: "a", amount: "10", available_at: "soon" }, { id: "b", amount: "-4" }, { id: "c", amount: "1" }) === "1");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
