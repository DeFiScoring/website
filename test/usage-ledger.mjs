// #857 price book and receipts, #858 reservation, #859 settlement journal.
// Synthetic receipts and a synthetic tariff only; no AI binding, no billing.
import * as P from "../worker/lib/usage-pricebook.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";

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
check("truncated is billable only if the output is accepted", cl.truncated.billable && cl.truncated.accept_required, cl.truncated);
for (const k of ["canceled", "timed_out", "rejected", "cached", "retried", "missing_usage"]) check(`${k} is not billable`, !cl[k].billable && cl[k].nano === 0n, cl[k]);
check("an estimated token count is never charged", !P.classifyReceipt(rc("e1", M20, 10, 10, { usage: { prompt_tokens: 10, completion_tokens: 10, source: "estimate" } }), P.PRICE_BOOK, Q).billable, null);
check("a double-counted receipt is charged once", P.priceRun([rc("d", M20, 1000, 0), rc("d", M20, 1000, 0)], P.PRICE_BOOK, Q).nano === 200_000n, null);
check("an unqualified route is nonbillable by default", P.classifyReceipt(rc("u", M20, 10, 10)).reason === "route not qualified for billing", null);
check("vendor cost is a separate wholesale record, never a tariff", cl.retried.vendor_cost_record.customer_tariff === false, null);

console.log("#858 reservation");
const NOW = 1_000;
const mk = (over = {}) => new PayerLedger({ payer_id: "pay_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n, m2: 60_000_000n }, books: { b1: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n, ...over });
const scope = (o = {}) => ({ member_id: "m1", book_id: "b1", tariff_revision: "t5", rate_revision: REV, policy_version: "pol-3", membership_version: 7, current_membership_version: 7, permission: true, quote_expires_at: 2_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: "plan-a", ...o });
{
  const L = mk();
  const a = L.reserve({ key: "k1", scope: scope({ max_nano: 55_000_000n }), now: NOW });
  const b = L.reserve({ key: "k2", scope: scope({ member_id: "m2", max_nano: 55_000_000n }), now: NOW });
  check("two competing runs over the combined limit: only one reserves", a.ok && !b.ok && b.code === "over_payer_cap", b);
  check("repeating the same key returns the original job", L.reserve({ key: "k1", scope: scope({ max_nano: 55_000_000n }), now: NOW }).job.job_id === a.job.job_id, null);
  check("same key with a changed tariff conflicts", L.reserve({ key: "k1", scope: scope({ max_nano: 55_000_000n, tariff_revision: "t6" }), now: NOW }).code === "idempotency_conflict", null);
  check("same key with a changed scope conflicts", L.reserve({ key: "k1", scope: scope({ max_nano: 55_000_000n, book_id: "b2" }), now: NOW }).code === "idempotency_conflict", null);
}
{
  const L = mk();
  check("member over its own cap", L.reserve({ key: "x", scope: scope({ max_nano: 61_000_000n }), now: NOW }).code === "over_member_cap", null);
  check("expired quote", L.reserve({ key: "x", scope: scope(), now: 2_000 }).code === "quote_expired", null);
  check("stale policy", L.reserve({ key: "x", scope: scope({ policy_version: "pol-2" }), now: NOW }).code === "stale_policy", null);
  check("stale membership", L.reserve({ key: "x", scope: scope({ membership_version: 6 }), now: NOW }).code === "stale_membership", null);
  check("permission denied", L.reserve({ key: "x", scope: scope({ permission: false }), now: NOW }).code === "permission_denied", null);
  check("rollover: a new period is refused against an open ledger", L.reserve({ key: "x", scope: scope({ period: "2027-01" }), now: NOW }).code === "wrong_period", null);
  const inv = mk({ invoice_capacity_nano: 10_000_000n });
  check("invoice capacity is a cap of its own", inv.reserve({ key: "x", scope: scope(), now: NOW }).code === "over_invoice_cap", null);
  L.authority_available = false;
  check("unavailable authority refuses (never approves from a cached total)", L.reserve({ key: "y", scope: scope(), now: NOW }).code === "authority_unavailable", null);
}
{
  const L = mk();
  check("no dispatch without a reservation", L.dispatch("nope").code === "no_reservation", null);
  L.reserve({ key: "k", scope: scope(), now: NOW });
  check("allocations above the signed maximum are refused", L.allocate("k", [{ task: "portfolio", max_nano: 20_000_000n }, { task: "editor", max_nano: 5_000_000n }]).code === "allocations_exceed_maximum", null);
  check("allocations within the maximum are accepted", L.allocate("k", [{ task: "portfolio", max_nano: 15_000_000n }, { task: "editor", max_nano: 7_950_000n }]).ok, null);
  check("dispatch after reserve and allocate", L.dispatch("k").ok, null);
  check("a duplicate pending effect cannot dispatch twice", L.dispatch("k").code === "already_dispatched", null);
}

console.log("#859 settlement");
{
  const L = mk();
  L.reserve({ key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 22_950_000n }]); L.dispatch("k");
  const s = L.settle("k", { rate_revision: REV, nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb1" }, NOW + 1);
  check("fivefold tariff: reserve 0.02295, settle 0.0145125, release 0.0084375", P.usd(22_950_000n) === "0.02295" && P.usd(s.charged_nano) === "0.0145125" && P.usd(s.released_nano) === "0.0084375", s);
  check("a duplicate callback creates no second charge", L.settle("k", { rate_revision: REV, nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb1" }, NOW + 2).duplicate === true && L.journal.filter((e) => e.kind === "capture").length === 1, null);
  check("journal reconciles", L.reconcile().ok, L.reconcile());
  check("an agreed refund applies once", L.refund("k", "rf1", 1_000_000n, NOW + 3).ok && L.refund("k", "rf1", 1_000_000n, NOW + 4).duplicate === true && L.journal.filter((e) => e.kind === "reversal").length === 1, null);
  check("still reconciles after the refund", L.reconcile().ok, L.reconcile());
  const st = L.statement();
  check("rounding happens only at the statement: 0.0135125 → 0.01", st.exact_nano === 13_512_500n && st.total_usd === "0.01", st);
}
{
  // An early callback is refused without consuming its id; the redelivery after dispatch settles.
  const L = mk();
  L.reserve({ key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 22_950_000n }]);
  const early = L.settle("k", { rate_revision: REV, nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb9" }, NOW + 1);
  check("a callback before dispatch is refused", early.ok === false && early.code === "cannot_settle_reserved", early);
  L.dispatch("k");
  const late = L.settle("k", { rate_revision: REV, nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb9" }, NOW + 2);
  check("the redelivered callback settles the job (not swallowed as a duplicate)", late.ok && !late.duplicate && L.jobs.get("k").state === "settled" && L.journal.filter((e) => e.kind === "capture").length === 1, late);
  check("a third delivery is then a duplicate with no second charge", L.settle("k", { rate_revision: REV, nano: priced.nano, accepted_digest: "sha256:out", callback_id: "cb9" }, NOW + 3).duplicate === true && L.journal.filter((e) => e.kind === "capture").length === 1, null);
  check("journal reconciles after the early-callback sequence", L.reconcile().ok, L.reconcile());
}
{
  // A callback id already used by one job cannot settle (or be reported as a duplicate for) another job.
  const L = mk();
  for (const k of ["a", "b"]) { L.reserve({ key: k, scope: scope(), now: NOW }); L.allocate(k, [{ task: "all", max_nano: 22_950_000n }]); L.dispatch(k); }
  L.settle("a", { rate_revision: REV, nano: priced.nano, accepted_digest: "d", callback_id: "cbX" }, NOW + 1);
  const other = L.settle("b", { rate_revision: REV, nano: priced.nano, accepted_digest: "d", callback_id: "cbX" }, NOW + 2);
  check("a callback id reused on another job is refused and leaves that job open", other.code === "callback_conflict" && L.jobs.get("b").state === "dispatched", other);
}
{
  // A no-charge release also consumes the id, so redelivery cannot later capture.
  const L = mk();
  L.reserve({ key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 1n }]); L.dispatch("k");
  L.settle("k", { rate_revision: REV, nano: 100n, accepted_digest: null, callback_id: "cbR" }, NOW + 1);
  check("redelivery after a no-charge release is a duplicate, not a capture", L.settle("k", { rate_revision: REV, nano: 100n, accepted_digest: "d", callback_id: "cbR" }, NOW + 2).duplicate === true && L.journal.filter((e) => e.kind === "capture").length === 0, null);
}
{
  // #857: settlement must use the price book the job reserved under.
  const L = mk();
  L.reserve({ key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 22_950_000n }]); L.dispatch("k");
  const other = L.settle("k", { nano: priced.nano, rate_revision: "SOME-OTHER-BOOK", accepted_digest: "d", callback_id: "cbV" }, NOW + 1);
  check("usage priced on another price book is refused; nothing captured; job stays open", other.code === "rate_revision_mismatch" && L.jobs.get("k").state === "dispatched" && !L.journal.some((e) => e.kind === "capture"), other);
  check("usage with no price-book revision is refused", L.settle("k", { nano: priced.nano, accepted_digest: "d", callback_id: "cbV" }, NOW + 2).code === "rate_revision_missing", null);
  const ok = L.settle("k", { nano: priced.nano, rate_revision: priced.rate_revision, accepted_digest: "d", callback_id: "cbV" }, NOW + 3);
  check("the correctly priced redelivery then settles (refusals did not consume the callback id)", ok.ok && !ok.duplicate && L.jobs.get("k").state === "settled", ok);
  check("priceRun reports the revision it priced with, matching the journal", priced.rate_revision === REV && L.journal.filter((e) => e.kind === "capture").every((e) => e.rate_revision === REV), null);
  check("journal reconciles after the revision refusals", L.reconcile().ok, L.reconcile());
}
for (const [name, priced2] of [["missing counters", { nano: null, accepted_digest: "d" }], ["calculation above the cap", { nano: 10_000_000n, accepted_digest: "d" }], ["no accepted output", { nano: 100n, accepted_digest: null }], ["permission lost", { nano: 100n, accepted_digest: "d", permission_ok: false }]]) {
  const L = mk();
  L.reserve({ key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 1n }]); L.dispatch("k");
  const s = L.settle("k", { rate_revision: REV, ...priced2 }, NOW + 1);
  check(`${name}: no customer charge, full release, vendor cost kept`, s.charged_nano === 0n && s.reason === name && L.journal.some((e) => e.kind === "usage" && "vendor_nano" in e), s);
}
{
  const L = mk();
  L.reserve({ key: "k", scope: scope(), now: NOW }); L.allocate("k", [{ task: "all", max_nano: 1n }]); L.dispatch("k"); L.markUncertain("k");
  check("unknown outcome blocks duplicate execution", L.dispatch("k").code === "outcome_unknown", null);
  check("a new key for the same work is still bounded by caps (no free retry)", L.committed() === 22_950_000n, null);
  L.journal.push({ seq: 99, kind: "capture", job_id: L.jobs.get("k").job_id, nano: 5n });
  check("a journal difference freezes paid dispatch for the scope", !L.reconcile().ok && L.frozen && L.reserve({ key: "z", scope: scope(), now: NOW }).code === "frozen", L.frozen);
}

console.log("#858 seeded sequences (serialized evidence)");
{
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let violations = 0, transitions = 0;
  for (let s = 0; s < 2000; s++) {
    const L = mk();
    for (let t = 0; t < 50; t++) {
      transitions++;
      const key = "k" + Math.floor(rnd() * 6), op = rnd();
      if (op < 0.35) L.reserve({ key, scope: scope({ member_id: rnd() < 0.5 ? "m1" : "m2", max_nano: BigInt(1 + Math.floor(rnd() * 40_000_000)) }), now: NOW });
      else if (op < 0.5) L.allocate(key, [{ task: "a", max_nano: 1n }]);
      else if (op < 0.65) L.dispatch(key);
      else if (op < 0.85) L.settle(key, { rate_revision: REV, nano: BigInt(Math.floor(rnd() * 3_000_000)), accepted_digest: rnd() < 0.8 ? "d" : null, callback_id: "cb" + Math.floor(rnd() * 8) }, NOW);
      else if (op < 0.92) L.markUncertain(key);
      else L.refund(key, "rf" + Math.floor(rnd() * 4), 1n, NOW);
      if (L.committed() > 100_000_000n) violations++;
      for (const m of ["m1", "m2"]) if (L.committed((j) => j.member_id === m) > 60_000_000n) violations++;
      for (const j of L.jobs.values()) if (j.captured_nano > j.max_nano) violations++;
    }
    if (!L.reconcile().ok) violations++;
  }
  check(`2,000 sequences × 50 transitions (${transitions}): no cap breach, no over-capture, journal reconciles`, violations === 0, violations);
  console.log("  – distributed concurrency (two isolates racing one Durable Object) is NOT exercised here: no workerd DO harness for it yet");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
