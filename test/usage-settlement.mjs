// #859 settlement scenarios beyond the happy path. Synthetic fivefold tariff; no money moves.
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import * as P from "../worker/lib/usage-pricebook.js";

let pass = 0, fail = 0;
const big = (_, v) => (typeof v === "bigint" ? String(v) : v);
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, big)}`); };
const REV = P.PRICE_BOOK.revision;
const NOW = 1_000;
const mk = () => fixturePayerLedger({ payer_id: "pay_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { b1: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n });
const scope0 = (o = {}) => ({ member_id: "m1", book_id: "b1", tariff_revision: "t5", rate_revision: REV, policy_version: "pol-3", membership_version: 7, current_membership_version: 7,
  quote_expires_at: 2_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: "plan-a", ...o });
const scope = (o = {}) => accepted(scope0(o));
// Explicit price acceptance (price-acceptance.js): fixtures accept exactly the scope they reserve,
// unless a test passes its own `acceptance` (null for none).
const accepted = (s) => ("acceptance" in s ? s : { ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id,
  max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER } });

const VENDOR = 2_902_500n;   // the verified four-call example, list tariff
const run = (L, key = "k") => { reserveFixture(L, { key, scope: scope(), now: NOW }); L.allocate(key, [{ task: "all", max_nano: 22_950_000n }]); L.dispatch(key); };
const good = (o = {}) => ({ nano: VENDOR, accepted_digest: "sha256:out", rate_revision: REV, callback_id: "cb1", ...o });

console.log("no new customer charge");
for (const [name, setup, expectReason] of [
  ["cancellation before dispatch", (L) => { reserveFixture(L, { key: "k", scope: scope(), now: NOW }); return L.cancel("k", NOW + 1); }, "canceled before dispatch"],
  ["internal retry / failed validation (no accepted output)", (L) => { run(L); return L.settle("k", good({ accepted_digest: null }), NOW + 1); }, "no accepted output"],
  ["undelivered partial output", (L) => { run(L); return L.settle("k", good({ accepted_digest: null, callback_id: "cbp" }), NOW + 1); }, "no accepted output"],
]) {
  const L = mk();
  const r = setup(L);
  check(`${name}: charged 0, whole hold released`, r.charged_nano === 0n && r.released_nano === 22_950_000n && L.journal.some((e) => e.reason === expectReason), r);
  check(`${name}: journal reconciles, statement 0.00`, L.reconcile().ok && L.statement().total_usd === "0.00", L.reconcile());
}
{
  // Price change between quote and settlement: PR #898's rule (owner decision 2026-12-18). The settlement
  // is refused, nothing is charged or released, the hold stays open, and the callback id stays free.
  const L = mk();
  run(L);
  const r = L.settle("k", good({ rate_revision: "synthetic-2027-01-01", callback_id: "cb-price" }), NOW + 1);
  check("price change between quote and settlement: refused, hold kept, nothing charged or released",
    r.ok === false && r.code === "rate_revision_mismatch" && L.jobs.get("k").state === "dispatched" && !L.journal.some((e) => e.kind === "capture" || e.kind === "release"), r);
  const again = L.settle("k", good({ callback_id: "cb-price" }), NOW + 2);
  check("price change: the same callback id, priced on the reserved book, then settles once; journal reconciles",
    again.ok && !again.duplicate && L.jobs.get("k").state === "settled" && L.reconcile().ok, again);
}
{
  const L = mk(); run(L);
  L.settle("k", good(), NOW + 1);
  const d = L.settle("k", good(), NOW + 2);
  const d2 = L.settle("k", good({ callback_id: "cb-other" }), NOW + 3);
  check("duplicate callbacks (same id or a new id after settlement) create no second charge", d.duplicate && !d2.ok && L.statement().exact_nano === 14_512_500n, { d, d2 });
}

console.log("delayed usage and hold expiry");
{
  const L = mk();
  reserveFixture(L, { key: "never", scope: scope({ max_nano: 1_000_000n }), now: NOW });
  run(L, "slow");
  const ex = L.expireHolds(NOW + 3_600_001, { hold_ttl_ms: 3_600_000, reconcile_deadline_ms: 86_400_000 });
  check("a never-dispatched hold expires and is released", ex.expired.length === 1 && L.jobs.get("never").state === "expired", ex);
  check("dispatched work is not released by expiry (its cost may be real)", L.jobs.get("slow").state === "dispatched", L.jobs.get("slow").state);
  const late = L.settle("never", good({ callback_id: "late1" }), NOW + 4_000_000);
  check("usage that arrives for an expired hold is refused, no charge", !late.ok && late.code === "cannot_settle_expired", late);
  const delayed = L.settle("slow", good({ callback_id: "late2" }), NOW + 7_200_000);
  check("delayed usage for dispatched work settles once within its maximum", delayed.ok && delayed.charged_nano === 14_512_500n, delayed);
  const od = mk(); run(od); od.markUncertain("k");
  check("uncertain work past the reconciliation deadline is listed for review, not released", od.expireHolds(NOW + 90_000_000, { hold_ttl_ms: 1, reconcile_deadline_ms: 86_400_000 }).overdue_for_review.length === 1 && od.jobs.get("k").state === "uncertain", null);
}

console.log("crash between delivery and posting");
{
  const L = mk(); run(L);
  L.markUncertain("k");                          // output delivered, posting crashed
  check("the unknown outcome blocks a second execution", L.dispatch("k").code === "outcome_unknown", null);
  const s = L.settle("k", good({ callback_id: "recovered" }), NOW + 10);
  check("reconciled from the receipt: charged once", s.charged_nano === 14_512_500n, s);
  check("a replayed delivery is a duplicate", L.settle("k", good({ callback_id: "recovered" }), NOW + 11).duplicate === true, null);
}

console.log("refunds and late reversal");
{
  const L = mk(); run(L); L.settle("k", good(), NOW + 1);
  const before = L.statement();
  check("statement before refund: 0.0145125 exact → 0.01", before.exact_nano === 14_512_500n && before.total_usd === "0.01", before);
  L.refund("k", "rf-agreed", 14_512_500n, NOW + 100);
  const dup = L.refund("k", "rf-agreed", 14_512_500n, NOW + 101);
  check("a duplicate refund id applies once", dup.duplicate && L.journal.filter((e) => e.kind === "reversal").length === 1, null);
  check("a second refund id cannot exceed the capture", L.refund("k", "rf-other", 1n, NOW + 102).code === "refund_exceeds_capture", null);
  const after = L.statement();
  check("late reversal: one compensating entry; statement nets to zero; journal reconciles", after.exact_nano === 0n && L.reconcile().ok, after);
}

console.log("backup restore");
{
  const L = mk(); run(L);
  const backup = L.snapshot();                      // taken before settlement
  L.settle("k", good({ callback_id: "cb-before-crash" }), NOW + 1);
  const projection = L.journal.map((e) => ({ ...e })); // D1 reporting projection kept going
  const R = PayerLedger.restore(backup, { projection: JSON.parse(JSON.stringify(projection, big)).map((e) => ({ ...e, nano: BigInt(e.nano) })) });
  check("restoring an older backup replays the projection: the job is settled again, not open", R.jobs.get("k").state === "settled" && R.jobs.get("k").captured_nano === 14_512_500n, R.jobs.get("k"));
  check("the redelivered callback after restore is a duplicate, not a second charge", R.settle("k", good({ callback_id: "cb-before-crash" }), NOW + 50).duplicate === true && R.statement().exact_nano === 14_512_500n, null);
  check("the restored ledger reconciles and is not frozen", R.reconcile().ok && !R.frozen, R.reconcile());
  const bad = projection.map((e) => ({ ...e })); bad[0].nano = 1n;
  check("a projection that disagrees with the backup freezes the scope", PayerLedger.restore(backup, { projection: bad }).frozen === "restore disagrees with projection", null);
  const plain = PayerLedger.restore(backup);
  check("without the projection the restored job is still open (known limitation: restore must use the projection)", plain.jobs.get("k").state === "dispatched", plain.jobs.get("k").state);
}

console.log("full reconciliation");
{
  const L = mk(); run(L, "a"); run(L, "b"); reserveFixture(L, { key: "c", scope: scope({ max_nano: 1_000_000n }), now: NOW });
  L.settle("a", good({ callback_id: "x1" }), NOW + 1);
  L.settle("b", good({ callback_id: "x2", accepted_digest: null }), NOW + 1);
  const captured = [...L.jobs.values()].reduce((t, j) => t + j.captured_nano, 0n);
  const held = [...L.jobs.values()].filter((j) => ["reserved", "dispatched", "uncertain"].includes(j.state)).reduce((t, j) => t + j.max_nano, 0n);
  const net = L.journal.filter((e) => ["hold", "release", "capture"].includes(e.kind)).reduce((t, e) => t + (e.kind === "capture" ? 0n : e.nano), 0n);
  check("held balance from jobs equals the journal's open holds", held === 1_000_000n && net - captured === held, { held, net, captured });
  check("remaining payer limit = cap − committed", 100_000_000n - L.committed() === 100_000_000n - captured - held, null);
  check("statement total equals captures minus reversals", L.statement().exact_nano === captured, null);
  check("accepted output digest is bound to the settled job", L.jobs.get("a").accepted_digest === "sha256:out" && L.jobs.get("b").accepted_digest === undefined, null);
  check("vendor cost is tracked on usage entries separately from captures", L.journal.filter((e) => e.kind === "usage").every((e) => "vendor_nano" in e || e.reason), null);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
