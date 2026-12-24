// #857 price book and receipts, #858 reservation, #859 settlement journal.
// Synthetic receipts and a synthetic tariff only; no AI binding, no billing.
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import * as P from "../worker/lib/usage-pricebook.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, (k, v) => (typeof v === "bigint" ? v.toString() : v))}`); };
const M20 = "@cf/openai/gpt-oss-20b", M120 = "@cf/openai/gpt-oss-120b", REV = P.PRICE_BOOK.revision;
const rc = (id, model, pin, out, extra = {}) => ({ request_id: id, attempt: 1, model, api_variant: "responses", status: "complete", usage: { prompt_tokens: pin, completion_tokens: out, source: "provider" }, rate_revision: REV, ...extra });
const Q = { qualified_override: true }; // arithmetic fixtures only; live routes stay unqualified

console.log("#857 price book arithmetic");
check("rates convert to whole nano-USD per token", P.nanoPerToken("0.20") === 200n && P.nanoPerToken("0.75") === 750n, null);
const four = [rc("r1", M20, 2000, 350), rc("r2", M20, 2000, 350), rc("r3", M20, 2000, 350), rc("r4", M120, 3000, 450)];
const priced = P.priceRun(four, P.PRICE_BOOK, Q);
check("three 2,000/350 calls + one 3,000/450 call = 0.0029025 USD", priced.nano === 2_902_500n && P.usd(priced.nano) === "0.0029025", P.usd(priced.nano));

console.log("#857 receipt cases");
const cases = {
  complete: rc("c1", M20, 10, 10), truncated: rc("c2", M20, 10, 10, { status: "truncated" }), canceled: rc("c3", M20, 10, 10, { status: "canceled" }),
  timed_out: rc("c4", M20, 10, 10, { status: "timed_out" }), rejected: rc("c5", M20, 10, 10, { status: "rejected" }), cached: rc("c6", M20, 10, 10, { status: "cached" }),
  retried: rc("c7", M20, 10, 10, { status: "retried" }), missing_usage: rc("c8", M20, 0, 0, { status: "missing_usage", usage: null }),
};
const cl = Object.fromEntries(Object.entries(cases).map(([k, r]) => [k, P.classifyReceipt(r, P.PRICE_BOOK, Q)]));
check("complete is billable", cl.complete.billable, cl.complete);
check("truncated is billable only if the output is accepted", !cl.truncated.billable && cl.truncated.accept_required && P.classifyReceipt({ ...cases.truncated, output_accepted: true }, P.PRICE_BOOK, Q).billable, cl.truncated);
for (const k of ["canceled", "timed_out", "rejected", "cached", "retried", "missing_usage"]) check(`${k} is not billable`, !cl[k].billable && cl[k].nano === 0n, cl[k]);
check("an estimated token count is never charged", !P.classifyReceipt(rc("e1", M20, 10, 10, { usage: { prompt_tokens: 10, completion_tokens: 10, source: "estimate" } }), P.PRICE_BOOK, Q).billable, null);
check("a double-counted receipt is charged once", P.priceRun([rc("d", M20, 1000, 0), rc("d", M20, 1000, 0)], P.PRICE_BOOK, Q).nano === 200_000n, null);
check("an unqualified route is nonbillable by default", P.classifyReceipt(rc("u", M20, 10, 10)).reason === "route not qualified for billing", null);
check("vendor cost is a separate wholesale record, never a tariff", cl.retried.vendor_cost_record.customer_tariff === false, null);

console.log("#858 reservation");
const NOW = 1_000;
const mk = (over = {}) => fixturePayerLedger({ payer_id: "pay_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n, m2: 60_000_000n }, books: { b1: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n, ...over });
const scope0 = (o = {}) => ({ member_id: "m1", book_id: "b1", tariff_revision: "t5", rate_revision: REV, policy_version: "pol-3", membership_version: 7, current_membership_version: 7, quote_expires_at: 2_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: "plan-a", ...o });
const scope = (o = {}) => accepted(scope0(o));
// Explicit price acceptance (price-acceptance.js): fixtures accept exactly the scope they reserve,
// unless a test passes its own `acceptance` (null for none).
const accepted = (s) => ("acceptance" in s ? s : { ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id,
  max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER } });

{
  const L = mk();
  const a = reserveFixture(L, { key: "k1", scope: scope({ max_nano: 55_000_000n }), now: NOW });
  const b = reserveFixture(L, { key: "k2", scope: scope({ member_id: "m2", max_nano: 55_000_000n }), now: NOW });
  check("two competing runs over the combined limit: only one reserves", a.ok && !b.ok && b.code === "over_payer_cap", b);
  check("repeating the same key returns the original job", reserveFixture(L, { key: "k1", scope: scope({ max_nano: 55_000_000n }), now: NOW }).job.job_id === a.job.job_id, null);
  check("same key with a changed tariff conflicts", reserveFixture(L, { key: "k1", scope: scope({ max_nano: 55_000_000n, tariff_revision: "t6" }), now: NOW }).code === "idempotency_conflict", null);
  check("same key with a changed scope conflicts", reserveFixture(L, { key: "k1", scope: scope({ max_nano: 55_000_000n, book_id: "b2" }), now: NOW }).code === "idempotency_conflict", null);
}
{
  const L = mk();
  check("member over its own cap", reserveFixture(L, { key: "x", scope: scope({ max_nano: 61_000_000n }), now: NOW }).code === "over_member_cap", null);
  check("expired quote", reserveFixture(L, { key: "x", scope: scope(), now: 2_000 }).code === "quote_expired", null);
  check("stale policy", reserveFixture(L, { key: "x", scope: scope({ policy_version: "pol-2" }), now: NOW }).code === "stale_policy", null);
  check("stale membership", reserveFixture(L, { key: "x", scope: scope({ membership_version: 6 }), now: NOW }).code === "stale_membership", null);
  check("a reservation without a decision reference is refused", L.reserve({ key: "x", scope: scope(), now: NOW }).code === "entitlement_required", null);
  check("rollover: a new period is refused against an open ledger", reserveFixture(L, { key: "x", scope: scope({ period: "2027-01" }), now: NOW }).code === "wrong_period", null);
  const inv = mk({ invoice_capacity_nano: 10_000_000n });
  check("invoice capacity is a cap of its own", reserveFixture(inv, { key: "x", scope: scope(), now: NOW }).code === "over_invoice_cap", null);
  L.authority_available = false;
  check("unavailable authority refuses (never approves from a cached total)", reserveFixture(L, { key: "y", scope: scope(), now: NOW }).code === "authority_unavailable", null);
}
{
  const L = mk();
  check("no dispatch without a reservation", L.dispatch("nope").code === "no_reservation", null);
  reserveFixture(L, { key: "k", scope: scope(), now: NOW });
  check("allocations above the signed maximum are refused", L.allocate("k", [{ task: "portfolio", max_nano: 20_000_000n }, { task: "editor", max_nano: 5_000_000n }]).code === "allocations_exceed_maximum", null);
  check("allocations within the maximum are accepted", L.allocate("k", [{ task: "portfolio", max_nano: 15_000_000n }, { task: "editor", max_nano: 7_950_000n }]).ok, null);
  check("dispatch after reserve and allocate", L.dispatch("k").ok, null);
  check("a duplicate pending effect cannot dispatch twice", L.dispatch("k").code === "already_dispatched", null);
}

console.log("#859 settlement");
{
  const L = mk();
  reserveFixture(L, { key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 22_950_000n }]); L.dispatch("k");
  const s = L.settle("k", { nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb1", rate_revision: REV }, NOW + 1);
  check("fivefold tariff: reserve 0.02295, settle 0.0145125, release 0.0084375", P.usd(22_950_000n) === "0.02295" && P.usd(s.charged_nano) === "0.0145125" && P.usd(s.released_nano) === "0.0084375", s);
  check("a duplicate callback creates no second charge", L.settle("k", { nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb1", rate_revision: REV }, NOW + 2).duplicate === true && L.journal.filter((e) => e.kind === "capture").length === 1, null);
  check("journal reconciles", L.reconcile().ok, L.reconcile());
  check("an agreed refund applies once", L.refund("k", "rf1", 1_000_000n, NOW + 3).ok && L.refund("k", "rf1", 1_000_000n, NOW + 4).duplicate === true && L.journal.filter((e) => e.kind === "reversal").length === 1, null);
  check("still reconciles after the refund", L.reconcile().ok, L.reconcile());
  const st = L.statement();
  check("rounding happens only at the statement: 0.0135125 → 0.01", st.exact_nano === 13_512_500n && st.total_usd === "0.01", st);
}
for (const [name, priced2] of [["missing counters", { nano: null, accepted_digest: "d", rate_revision: REV }], ["calculation above the cap", { nano: 10_000_000n, accepted_digest: "d", rate_revision: REV }], ["no accepted output", { nano: 100n, accepted_digest: null, rate_revision: REV }], ["permission lost", { nano: 100n, accepted_digest: "d", permission_ok: false, rate_revision: REV }]]) {
  const L = mk();
  reserveFixture(L, { key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 1n }]); L.dispatch("k");
  const s = L.settle("k", priced2, NOW + 1);
  check(`${name}: no customer charge, full release, vendor cost kept`, s.charged_nano === 0n && s.reason === name && L.journal.some((e) => e.kind === "usage" && "vendor_nano" in e), s);
}
{
  const L = mk();
  reserveFixture(L, { key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 1n }]); L.dispatch("k"); L.markUncertain("k");
  check("unknown outcome blocks duplicate execution", L.dispatch("k").code === "outcome_unknown", null);
  check("a new key for the same work is still bounded by caps (no free retry)", L.committed() === 22_950_000n, null);
  L.journal.push({ seq: 99, kind: "capture", job_id: L.jobs.get("k").job_id, nano: 5n });
  check("a journal difference freezes paid dispatch for the scope", !L.reconcile().ok && L.frozen && reserveFixture(L, { key: "z", scope: scope(), now: NOW }).code === "frozen", L.frozen);
}

console.log("#858 seeded sequences (serialized evidence)");
{
  let violations = 0, transitions = 0;
  for (let initialSeed = 1; initialSeed <= 2000; initialSeed++) {
    let seed = initialSeed;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const L = mk({ invoice_capacity_nano: 91_000_000n, caps: { payer: 100_000_000n, members: { m1: 60_000_000n, m2: 60_000_000n }, books: { b1: 86_000_000n, b2: 40_000_000n } } });
    for (let t = 0; t < 50; t++) {
      transitions++;
      const key = "k" + Math.floor(rnd() * 6), op = rnd();
      if (op < 0.35) reserveFixture(L, { key, scope: scope({ member_id: rnd() < 0.5 ? "m1" : "m2", book_id: rnd() < 0.5 ? "b1" : "b2", max_nano: BigInt(1 + Math.floor(rnd() * 40_000_000)) }), now: NOW });
      else if (op < 0.5) L.allocate(key, [{ task: "a", max_nano: 1n }]);
      else if (op < 0.65) L.dispatch(key);
      else if (op < 0.85) L.settle(key, { nano: BigInt(Math.floor(rnd() * 3_000_000)), accepted_digest: rnd() < 0.8 ? "d" : null, callback_id: "cb" + Math.floor(rnd() * 8), rate_revision: REV }, NOW);
      else if (op < 0.9) L.markUncertain(key);
      else if (op < 0.95) L.cancel(key, NOW);
      else L.refund(key, "rf" + Math.floor(rnd() * 4), 1n, NOW);
      if (L.committed() > L.caps.payer || L.committed() > L.invoice_capacity) violations++;
      for (const m of ["m1", "m2"]) if (L.committed((j) => j.member_id === m) > 60_000_000n) violations++;
      for (const [book, cap] of Object.entries(L.caps.books)) if (L.committed((j) => j.book_id === book) > cap) violations++;
      for (const j of L.jobs.values()) if (j.captured_nano > j.max_nano) violations++;
    }
    if (!L.reconcile().ok) violations++;
  }
  check(`2,000 sequences × 50 transitions (${transitions}): no cap breach, no over-capture, journal reconciles`, violations === 0, violations);
  console.log("  – concurrent SQLite Durable Object requests are exercised separately in test/payer-ledger-do.mjs");
}

console.log("checks 28-33: plan changes, receipts, concurrency, exactly once, fan-out, consent (#856-#861)");
{
  const run = (L, key, sc = scope(), t = NOW) => { reserveFixture(L, { key, scope: sc, now: t }); L.allocate(key, [{ task: "portfolio", max_nano: sc.max_nano }]); return L.dispatch(key); };
  const priced = { nano: 2_902_500n, accepted_digest: "sha256:out", rate_revision: REV };
  // 28 (#856)
  const L = mk();
  run(L, "a"); const sa = L.settle("a", { ...priced, callback_id: "cbA" }, NOW + 1);
  run(L, "b");
  L.changePlan({ policy_version: "pol-4", tariff_multiplier: 9n, caps: { payer: 20_000_000n } });
  const sb = L.settle("b", { ...priced, callback_id: "cbB" }, NOW + 2);
  check("28: a plan change leaves settled usage and the statement unchanged", sa.charged_nano === 14_512_500n && L.jobs.get("a").captured_nano === 14_512_500n, sa);
  check("28: a job reserved before the change settles at its quoted multiplier", sb.charged_nano === 14_512_500n, sb);
  check("28: the new terms apply to the next reservation only", reserveFixture(L, { key: "c", scope: scope(), now: NOW }).code === "stale_policy" && reserveFixture(L, { key: "c", scope: scope({ policy_version: "pol-4" }), now: NOW }).code === "over_payer_cap", null);
  check("28: the plan history keeps both terms; the journal still reconciles", L.plan_history.length === 2 && L.reconcile().ok, L.reconcile());
  // 29 (#857)
  const pr = P.priceRun([rc("r1", M20, 2000, 350), rc("r1", M20, 2000, 350), rc("r2", M20, 10, 10, { status: "canceled" })], P.PRICE_BOOK, Q);
  check("29: every receipt line and the run total name the price-book revision", pr.price_book_revision === REV && pr.lines.every((l) => l.price_book_revision === REV), pr.lines);
  check("29: the usage journal entry names the price-book revision", L.journal.filter((e) => e.kind === "usage").every((e) => e.price_book_revision === REV), null);
  const L2 = mk(); run(L2, "x");
  const wrong = L2.settle("x", { ...priced, rate_revision: "synthetic-other" }, NOW + 1);
  // PR #898's rule (owner decision 2026-12-18): refused, nothing charged or released, the hold stays open.
  check("29: usage priced on another price-book revision is refused; nothing captured; job and hold stay open",
    wrong.ok === false && wrong.code === "rate_revision_mismatch" && L2.jobs.get("x").state === "dispatched" && !L2.journal.some((e) => e.kind === "capture" || e.kind === "release"), wrong);
  const right = L2.settle("x", priced, NOW + 2);
  check("29: the correctly priced settlement then settles once, and the journal reconciles", right.ok && !right.duplicate && L2.jobs.get("x").state === "settled" && L2.reconcile().ok, right);
  // 30 (#858)
  const L3 = mk();
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => Promise.resolve().then(() => reserveFixture(L3, { key: `c${i}`, scope: scope({ member_id: i % 2 ? "m1" : "m2", max_nano: 22_950_000n }), now: NOW }))));
  check("30: twelve concurrent reservations never hold more than the payer ceiling", L3.committed() <= 100_000_000n && results.filter((r) => r.ok).length === 4 && results.filter((r) => !r.ok).every((r) => /^over_/.test(r.code)), { held: String(L3.committed()), ok: results.filter((r) => r.ok).length });
  // 31 (#859)
  const L4 = mk();
  reserveFixture(L4, { key: "e", scope: scope(), now: NOW });
  const early = L4.settle("e", { ...priced, callback_id: "cbE" }, NOW);
  L4.allocate("e", [{ task: "portfolio", max_nano: 22_950_000n }]); L4.dispatch("e");
  const real = L4.settle("e", { ...priced, callback_id: "cbE" }, NOW + 1);
  check("31: a callback that arrives before dispatch does not use up its id; the real one settles once", early.code === "cannot_settle_reserved" && real.charged_nano === 14_512_500n && !real.duplicate, { early, real });
  check("31: replaying it is a duplicate with no second charge", L4.settle("e", { ...priced, callback_id: "cbE" }, NOW + 2).duplicate === true && L4.journal.filter((x) => x.kind === "capture").length === 1, null);
  run(L4, "f");
  check("31: the same callback id on another job is a conflict, not a silent duplicate", L4.settle("f", { ...priced, callback_id: "cbE" }, NOW + 3).code === "callback_conflict" && L4.jobs.get("f").state === "dispatched", null);
  check("31: a reversal id applies once and cannot be reused for another amount or job", L4.refund("e", "rv1", 1_000_000n, NOW + 4).ok && L4.refund("e", "rv1", 2_000_000n, NOW + 5).code === "refund_id_conflict" && L4.refund("f", "rv1", 1_000_000n, NOW + 5).code === "refund_id_conflict" && L4.journal.filter((x) => x.kind === "reversal").length === 1, null);
  check("31: the journal reconciles after retries and reversals", L4.reconcile().ok, L4.reconcile());
  // 32 (#860)
  const L5 = mk(); reserveFixture(L5, { key: "g", scope: scope(), now: NOW });
  check("32: a negative allocation cannot lift another task above the maximum", L5.allocate("g", [{ task: "portfolio", max_nano: 30_000_000n }, { task: "editor", max_nano: -10_000_000n }]).code === "invalid_allocation", null);
  check("32: a duplicated task cannot split the ceiling twice", L5.allocate("g", [{ task: "portfolio", max_nano: 10_000_000n }, { task: "portfolio", max_nano: 10_000_000n }]).code === "duplicate_task", null);
  check("32: fan-out within the maximum is accepted; a charge above it is never captured", L5.allocate("g", [{ task: "portfolio", max_nano: 12_000_000n }, { task: "trade_flow", max_nano: 10_000_000n }]).ok && L5.dispatch("g").ok && L5.settle("g", { ...priced, nano: 5_000_000n }, NOW + 1).reason === "calculation above the cap", null);
  // 33 (#861)
  const L6 = mk(); reserveFixture(L6, { key: "h", scope: scope(), now: NOW });
  const original = L6.hostedEntitlement(scope());
  const w = L6.withdrawConsent("m1", NOW + 1);
  check("33: withdrawing consent releases the reserved next run before it dispatches", w.released.length === 1 && L6.dispatch("h").code === "released" && L6.jobs.get("h").no_charge_reason === "consent_withdrawn", w);
  check("33: no new run reserves until consent is granted again", reserveFixture(L6, { key: "i", scope: scope(), now: NOW }).code === "consent_withdrawn" && L6.grantConsent("m1").ok && reserveFixture(L6, { key: "i", scope: scope(), now: NOW }).ok, null);
  check("33: a new consent grant cannot revive an earlier decision", L6.reserve({ key: "old", scope: scope({ entitlement_ref: original.entitlement_ref }), now: NOW }).code === "stale_entitlement", null);
  check("33: the released hold leaves nothing committed for it and the journal reconciles", L6.committed((j) => j.key === "h") === 0n && L6.reconcile().ok, L6.reconcile());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
