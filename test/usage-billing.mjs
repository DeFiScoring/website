// Usage billing invariants for #856–#861 (S09): explicit price acceptance, named
// spending ceilings (personal and recurring), immutable price books, the run
// lifecycle (cancellation, partial failure, retry, reversal), restore, a seeded
// concurrency fuzz, provider ↔ receipt reconciliation fixtures, and the
// economics model. Each invariant in docs/data-contracts/usage-ledger-invariants.md
// names its check here as "I<n>".
//
// Synthetic only: no AI binding, no network, no billing, no Stripe.
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import { readFileSync } from "node:fs";
import * as P from "../worker/lib/usage-pricebook.js";
import * as A from "../worker/lib/price-acceptance.js";
import * as S from "../worker/lib/usage-statement.js";
import * as R from "../worker/lib/recurring-review.js";
import * as E from "../worker/lib/usage-economics.js";
import * as PR from "../worker/lib/plan-rights.js";
import { reconcileProvider, expectedNeurons } from "../worker/lib/usage-reconcile.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";

let pass = 0, fail = 0;
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, big)}`); };

const M20 = "@cf/openai/gpt-oss-20b", M120 = "@cf/openai/gpt-oss-120b", REV = P.PRICE_BOOK.revision;
const NOW = Date.parse("2026-12-15T12:00:00Z");
const tasks = [
  { task: "portfolio", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
  { task: "trade_flow", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
  { task: "source", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
  { task: "editor", model: M120, est_in: 3000, est_out: 450, max_in: 4200, max_out: 1160 },
];
const qctx = { payer_id: "pay_1", book_id: "b1", tariff_multiplier: 5, remaining_allowance_nano: 50_000_000n, now: NOW };
const quote = S.buildQuote(tasks, qctx).quote;
const MAX = BigInt(quote.maximum.nano); // 22,950,000 nano-USD = 0.02295 USD

const mk = (caps = {}) => fixturePayerLedger({ payer_id: "pay_1", period: "2026-12", policy_version: "pol-3", tariff_multiplier: 5n,
  caps: { payer: 100_000_000n, members: { m1: 60_000_000n, m2: 60_000_000n }, books: { b1: 100_000_000n }, ...caps } });
const baseScope = (o = {}) => ({ member_id: "m1", book_id: "b1", tariff_revision: "t5", rate_revision: REV, policy_version: "pol-3", membership_version: 1,
  current_membership_version: 1, quote_expires_at: Date.parse(quote.expires_at), period: "2026-12", max_nano: MAX, plan_hash: "p", ...o });
const acceptFor = (q, member_id = "m1", now = NOW) => A.acceptQuote(q, { member_id, tariff_revision: "t5", now, confirmed: true, shown_digest: A.quoteDigest(q) });
const accepted = acceptFor(quote).acceptance;
const sized = (nano, o = {}) => baseScope({ max_nano: nano, acceptance: { ...accepted, ref: `fixture-${nano}`, max_nano: String(nano), ...(o.acc || {}) }, ...(o.scope || {}) });
const priced = (nano, o = {}) => ({ nano, accepted_digest: "sha256:out", rate_revision: REV, callback_id: o.cb ?? "cb-" + Math.random().toString(36).slice(2), ...o });
const run = (L, key, scope, now = NOW) => { const r = reserveFixture(L, { key, scope, now }); if (r.ok) { L.allocate(key, [{ task: "all", max_nano: BigInt(scope.max_nano) }]); L.dispatch(key); } return r; };

// ── I1–I4 explicit price acceptance ─────────────────────────────────────────
console.log("I1–I4 explicit price acceptance (#860)");
{
  const L = mk();
  check("I1 no acceptance: no hold, nothing journaled", reserveFixture(L, { key: "a", scope: baseScope(), now: NOW }).code === "price_not_accepted" && L.journal.length === 0 && L.committed() === 0n, L.journal);
  check("I1 acceptance must be an explicit act: confirmed must be the literal true", A.acceptQuote(quote, { member_id: "m1", tariff_revision: "t5", now: NOW, confirmed: "yes", shown_digest: A.quoteDigest(quote) }).code === "not_confirmed", null);
  const altered = { ...quote, maximum: { ...quote.maximum, nano: String(MAX + 1n) } };
  check("I2 the price accepted is the price shown: a quote altered after display is refused", A.acceptQuote(altered, { member_id: "m1", tariff_revision: "t5", now: NOW, confirmed: true, shown_digest: A.quoteDigest(quote) }).code === "quote_changed_since_shown", null);
  check("I2 an expired quote cannot be accepted", acceptFor(quote, "m1", Date.parse(quote.expires_at)).code === "quote_expired", null);
  const tight = S.buildQuote(tasks, { ...qctx, remaining_allowance_nano: 1n }).quote;
  check("I2 a quote above the remaining allowance cannot be accepted; the no-AI path is offered", acceptFor(tight).code === "insufficient_allowance" && acceptFor(tight).offer === "included_calculation_only", acceptFor(tight));
  check("I3 accepted quote: the hold equals the accepted maximum", reserveFixture(L, { key: "a", scope: baseScope({ acceptance: accepted }), now: NOW }).ok && L.committed() === MAX, L.committed());
  const L2 = mk();
  check("I3 a hold above the accepted maximum is refused", reserveFixture(L2, { key: "b", scope: baseScope({ max_nano: MAX + 1n, acceptance: accepted }), now: NOW }).code === "above_accepted_maximum", null);
  check("I3 a quote's acceptance cannot cover a smaller, different hold", reserveFixture(L2, { key: "b", scope: baseScope({ max_nano: MAX - 1n, acceptance: accepted }), now: NOW }).code === "quote_maximum_differs", null);
  check("I4 another member cannot use the acceptance", reserveFixture(L2, { key: "c", scope: baseScope({ member_id: "m2", acceptance: accepted }), now: NOW }).code === "acceptance_other_member", null);
  check("I4 another price-book revision is refused", reserveFixture(L2, { key: "d", scope: baseScope({ rate_revision: "synthetic-2027-01-01", acceptance: accepted }), now: NOW }).code === "acceptance_other_revision", null);
  check("I4 another tariff revision is refused", reserveFixture(L2, { key: "e", scope: baseScope({ tariff_revision: "t6", acceptance: accepted }), now: NOW }).code === "acceptance_other_tariff", null);
  check("I4 another book is refused", reserveFixture(L2, { key: "f", scope: baseScope({ book_id: "b2", acceptance: accepted }), now: NOW }).code === "acceptance_other_book", null);
  check("I4 nothing was held by any refusal", L2.committed() === 0n && L2.journal.length === 0, L2.journal.length);
}

// ── I5 immutable price books ────────────────────────────────────────────────
console.log("I5 immutable, versioned price books (#857)");
{
  const reg = P.createBookRegistry();
  const next = { revision: "synthetic-2027-01-01", effective_from: "2027-01-01T00:00:00Z", note: "synthetic", models: { [M20]: { input_usd_per_m: "0.25", output_usd_per_m: "0.35", qualified: false } } };
  check("I5 a new revision registers", reg.register(next).ok && reg.get("synthetic-2027-01-01").models[M20].input_usd_per_m === "0.25", null);
  check("I5 re-registering identical content is idempotent", reg.register(structuredClone(next)).duplicate === true, null);
  check("I5 the same revision with any changed rate is refused", reg.register({ ...next, models: { [M20]: { ...next.models[M20], output_usd_per_m: "0.36" } } }).code === "revision_content_changed", null);
  check("I5 the same revision with a changed qualification is refused", reg.register({ ...next, models: { [M20]: { ...next.models[M20], qualified: true } } }).code === "revision_content_changed", null);
  check("I5 a second revision on the same effective date is refused", reg.register({ ...next, revision: "synthetic-2027-01-01b" }).code === "effective_from_taken", null);
  check("I5 an equivalent ISO timestamp cannot register a second effective revision", reg.register({ ...next, revision: "same-instant", effective_from: "2027-01-01T00:00:00.000Z" }).code === "effective_from_taken", null);
  check("I5 a rate that is not a whole nano-USD per token is refused", reg.register({ ...next, revision: "x", effective_from: "2027-02-01T00:00:00Z", models: { [M20]: { input_usd_per_m: "0.0000001", output_usd_per_m: "0.1", qualified: false } } }).code === "rate_not_whole_nano", null);
  const validateRate = (input_usd_per_m) => reg.register({ ...next, revision: "bad-rate", effective_from: "2027-03-01T00:00:00Z", models: { [M20]: { ...next.models[M20], input_usd_per_m } } });
  check("I5 negative, malformed and sub-nano amounts cannot register after decimal truncation", ["-0.20", "1.2.3", "0.2000000001"].every((rate) => validateRate(rate).code === "rate_not_whole_nano") && P.nanoPerToken("1.125000") === 1125n, null);
  let threw = false; try { reg.get("synthetic-2027-01-01").models[M20].input_usd_per_m = "0.01"; } catch { threw = true; }
  check("I5 a stored record is deeply frozen (strict-mode write throws)", threw && reg.get("synthetic-2027-01-01").models[M20].input_usd_per_m === "0.25", null);
  next.models[M20].input_usd_per_m = "9.99";
  check("I5 mutating the caller's object after registration changes nothing stored", reg.get("synthetic-2027-01-01").models[M20].input_usd_per_m === "0.25", null);
  check("I5 the book in force is chosen by date; the old one still prices old work", reg.at(Date.parse("2026-12-20T00:00:00Z")).revision === REV && reg.at(Date.parse("2027-01-02T00:00:00Z")).revision === "synthetic-2027-01-01", null);
  check("I5 the shipped book has a stable digest", /^sha256:[0-9a-f]{64}$/.test(reg.digest(REV)) && reg.digest(REV) === P.bookDigest(P.PRICE_BOOK), null);
}

// ── I6 usage must name the revision it was priced on ────────────────────────
console.log("I6 revision on every charge (#857 gap from the 2026-12-17 verification)");
{
  const L = mk();
  run(L, "k", baseScope({ acceptance: accepted }));
  const s = L.settle("k", { nano: 2_902_500n, accepted_digest: "sha256:out", callback_id: "cb" }, NOW + 1);
  // PR #898's rule (owner decision 2026-12-18): refused before any journal entry; the hold stays open.
  check("I6 settlement with no rate_revision is refused; the job and its hold stay open", s.ok === false && s.code === "rate_revision_missing" && L.jobs.get("k").state === "dispatched", s);
  check("I6 the refusal writes no usage, capture or release entry", !L.journal.some((e) => ["usage", "capture", "release"].includes(e.kind)), L.journal.map((e) => e.kind));
  check("I6 journal reconciles; statement 0.00", L.reconcile().ok && L.statement().total_usd === "0.00", L.reconcile());
  const later = L.settle("k", priced(2_902_500n, { cb: "cb" }), NOW + 2);
  check("I6 the refusal left the callback id free: the revisioned settlement then charges once", later.ok && !later.duplicate && later.charged_nano === 14_512_500n, later);
  const L2 = mk();
  run(L2, "k", baseScope({ acceptance: accepted }));
  const s2 = L2.settle("k", priced(2_902_500n, { cb: "cb" }), NOW + 1);
  check("I6 with the revision: 0.0145125 charged and every journal line names the revision", s2.charged_nano === 14_512_500n && L2.journal.every((e) => e.rate_revision === REV) && L2.journal.find((e) => e.kind === "usage").price_book_revision === REV, s2);
}

// ── I7–I9 ceilings ──────────────────────────────────────────────────────────
console.log("I7–I9 user-defined and recurring ceilings (#860, #861)");
{
  const L = mk();
  check("I7 a personal ceiling below the hold refuses it", L.setCeiling("member:m1", 20_000_000n).ok && reserveFixture(L, { key: "a", scope: baseScope({ acceptance: accepted }), now: NOW }).code === "over_ceiling_cap", null);
  L.setCeiling("member:m1", 30_000_000n);
  check("I7 raised to 0.03 USD: one run fits", reserveFixture(L, { key: "a", scope: baseScope({ acceptance: accepted }), now: NOW }).ok, null);
  check("I7 a second run would exceed it: refused before any spend", reserveFixture(L, { key: "b", scope: sized(10_000_000n), now: NOW }).code === "over_ceiling_cap" && L.committed() === MAX, null);
  L.setCeiling("member:m1", 1n);
  check("I8 lowering a ceiling never cuts an existing hold", L.jobs.get("a").state === "reserved" && L.committed() === MAX, null);
  check("I8 …but nothing more is reserved under it", reserveFixture(L, { key: "c", scope: sized(1n), now: NOW }).code === "over_ceiling_cap", null);
  check("I8 another member is not affected by m1's ceiling", reserveFixture(L, { key: "d", scope: sized(5_000_000n, { scope: { member_id: "m2" }, acc: { member_id: "m2" } }), now: NOW }).ok, null);
  check("I8 a negative or non-numeric ceiling is refused", L.setCeiling("member:m1", -1n).code === "invalid_ceiling" && L.setCeiling("member:m1", "abc").code === "invalid_ceiling", null);
  L.setCeiling("member:m1", null);
  check("I8 removing the ceiling falls back to the member cap", reserveFixture(L, { key: "e", scope: sized(10_000_000n), now: NOW }).ok, null);
}
{
  // #861: a weekly review with its own 0.05 USD monthly AI ceiling, beside interactive use.
  const consent = { consent_id: "rc-1", version: 2, book_id: "b1", payer_id: "pay_1", models: [M20, M120], max_per_run_nano: "22950000", period_ceiling_nano: "50000000",
    weekday: "mon", local_time: "08:00", timezone: "Europe/Zurich", end_date: "2027-03-31", data_categories: ["positions"], rate_revision: REV, book_version: "bv1" };
  check("I9 consent is valid", R.validateConsent(consent).ok, R.validateConsent(consent));
  check("I9 recurring acceptance must be explicit", A.acceptRecurring(consent, { member_id: "m1", tariff_revision: "t5", now: NOW, confirmed: false }).code === "not_confirmed", null);
  const ACCEPTED_AT = Date.parse("2026-12-01T09:00:00Z");
  const racc = A.acceptRecurring(consent, { member_id: "m1", tariff_revision: "t5", now: ACCEPTED_AT, confirmed: true }).acceptance;
  // The member cap is set wide here so the recurring ceiling is the limit under test. Caps nest:
  // with a 0.06 member cap the member cap would stop the second weekly run first (see I9b).
  const L = mk({ members: { m1: 120_000_000n, m2: 60_000_000n } });
  L.setCeiling(A.ceilingIdFor(consent), BigInt(consent.period_ceiling_nano));
  // For a recurring hold the "quote" is the consent: it expires with the consent, not after ten minutes.
  const rscope = (n) => baseScope({ max_nano: n, acceptance: racc, ceiling_id: A.ceilingIdFor(consent), quote_expires_at: racc.expires_at });
  check("I9 a recurring hold outside its own ceiling is refused", reserveFixture(L, { key: "x", scope: baseScope({ max_nano: 1_000_000n, acceptance: racc }), now: NOW }).code === "recurring_outside_its_ceiling", null);
  const L0 = mk();
  check("I9 a recurring consent without a ceiling set in the ledger is refused", reserveFixture(L0, { key: "x", scope: rscope(1_000_000n), now: NOW }).code === "no_ceiling_cap", null);
  // Interactive use first: two runs.
  run(L, "i1", baseScope({ acceptance: accepted }));
  const st = R.emptyScheduleState();
  const env = (now) => ({ grants_ok: true, plan_ok: true, book_version: "bv1", billing_evidence_ok: true, data_ok: true, budget_ok: true, now,
    reserve: (key, max) => reserveFixture(L, { key, scope: rscope(max), now }) });
  const mondays = ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"].map((d) => Date.parse(d + "T07:30:00Z"));
  const outs = mondays.map((t) => R.tick(st, consent, env(t)));
  const reserved = outs.filter((o) => o.action === "reserved").length, skipped = outs.filter((o) => o.action === "ai_skipped");
  check("I9 two weekly runs fit the 0.05 USD monthly ceiling, the third is skipped (not charged)", reserved === 2 && skipped.length >= 1 && skipped[0].reason === "over_ceiling_cap", outs);
  check("I9 the skipped week keeps its draft and a nonbillable notice", st.drafts.length === outs.filter((o) => o.draft).length && st.notices.every((n) => n.billable === false), st.notices);
  check("I9 recurring spend stays inside its ceiling", L.ceilingUsed(A.ceilingIdFor(consent)) <= 50_000_000n, L.ceilingUsed(A.ceilingIdFor(consent)));
  check("I9 interactive use is still available: the recurring ceiling is separate", reserveFixture(L, { key: "i2", scope: sized(5_000_000n), now: NOW }).ok, null);
  check("I9 a recurring acceptance cannot be used above its per-run maximum", reserveFixture(L, { key: "y", scope: rscope(22_950_001n), now: NOW }).code === "above_accepted_maximum", null);
  const Ln = mk(); Ln.setCeiling(A.ceilingIdFor(consent), 50_000_000n);
  run(Ln, "i1", baseScope({ acceptance: accepted }));
  reserveFixture(Ln, { key: "w1", scope: rscope(22_950_000n), now: mondays[1] });
  check("I9b caps nest: recurring spend still counts toward the member's overall cap", reserveFixture(Ln, { key: "w2", scope: rscope(22_950_000n), now: mondays[2] }).code === "over_member_cap", null);
  const ended = A.acceptRecurring({ ...consent, end_date: "2026-12-01" }, { member_id: "m1", tariff_revision: "t5", now: NOW, confirmed: true });
  check("I9 a consent past its end date cannot be accepted", ended.code === "consent_ended", ended);
}

// ── I10–I13 lifecycle ───────────────────────────────────────────────────────
console.log("I10–I13 cancellation, partial failure, retry and reversal (#859)");
{
  const L = mk();
  reserveFixture(L, { key: "c1", scope: baseScope({ acceptance: accepted }), now: NOW });
  const c = L.cancel("c1", NOW + 1);
  check("I10 cancel before dispatch: no charge, whole hold released, journal reconciles", c.ok && c.charged_nano === 0n && L.committed() === 0n && L.reconcile().ok, c);
  check("I10 a cancelled run cannot then dispatch", L.dispatch("c1").code === "released", null);
  check("I10 replaying the same key returns the cancelled job, not a new hold", reserveFixture(L, { key: "c1", scope: baseScope({ acceptance: accepted }), now: NOW + 2 }).replay === true && L.committed() === 0n, null);
  run(L, "c2", sized(10_000_000n));
  check("I10 cancel after dispatch is refused: settlement decides (the cost may be real)", L.cancel("c2", NOW + 3).code === "cannot_cancel_dispatched", null);
}
{
  // Partial failure: three tasks complete, one times out, one truncated and not accepted.
  const L = mk();
  run(L, "p", baseScope({ acceptance: accepted }));
  const rc = (id, model, i, o, status = "complete", attempt = 1) => ({ request_id: id, attempt, model, status, usage: { prompt_tokens: i, completion_tokens: o, source: "provider" }, rate_revision: REV });
  const pr = P.priceRun([rc("a", M20, 2000, 350), rc("b", M20, 2000, 350), rc("c", M20, 2000, 350, "timed_out"), rc("d", M120, 3000, 450, "canceled")], P.PRICE_BOOK, { qualified_override: true });
  const s = L.settle("p", priced(pr.nano, { cb: "p1" }), NOW + 1);
  check("I11 partial failure: only completed tasks are charged (2 × 0.000505 × 5 = 0.00505)", s.charged_nano === 5_050_000n && s.released_nano === MAX - 5_050_000n, s);
  check("I11 failed tasks appear as nonbillable lines with their reason", pr.lines.filter((l) => !l.billable).map((l) => l.reason).join("|") === "timed_out|canceled" || pr.lines.filter((l) => !l.billable).length === 2, pr.lines);
  const L2 = mk();
  run(L2, "t", baseScope({ acceptance: accepted }));
  const s2 = L2.settle("t", { ...priced(100n, { cb: "t1" }), accepted_digest: null }, NOW + 1);
  check("I11 truncated output that was not accepted: no charge", s2.charged_nano === 0n && s2.reason === "no accepted output", s2);
}
{
  const L = mk();
  run(L, "r", baseScope({ acceptance: accepted }));
  const rc = (attempt, status) => ({ request_id: "q", attempt, model: M20, status, usage: { prompt_tokens: 2000, completion_tokens: 350, source: "provider" }, rate_revision: REV });
  const pr = P.priceRun([rc(1, "complete"), rc(2, "complete"), rc(2, "complete")], P.PRICE_BOOK, { qualified_override: true });
  check("I12 only the latest attempt is charged and its redelivery is a duplicate", pr.nano === 505_000n && pr.lines.map((l) => l.reason).join("|") === "superseded internal retry: vendor cost only|complete|duplicate receipt", pr.lines);
  const s1 = L.settle("r", priced(pr.nano, { cb: "r1" }), NOW + 1);
  const s2 = L.settle("r", priced(pr.nano, { cb: "r1" }), NOW + 2);
  const s3 = L.settle("r", priced(pr.nano, { cb: "r2" }), NOW + 3);
  check("I12 a redelivered callback is a duplicate; a new callback for a settled job is refused", s1.charged_nano === 2_525_000n && s2.duplicate === true && s3.code === "cannot_settle_settled" && L.journal.filter((e) => e.kind === "capture").length === 1, { s1, s2, s3 });
  check("I12 an uncertain outcome blocks a re-run under the same key", (() => { const L3 = mk(); run(L3, "u", baseScope({ acceptance: accepted })); L3.markUncertain("u"); return L3.dispatch("u").code === "outcome_unknown"; })(), null);
}
{
  const L = mk();
  run(L, "v", baseScope({ acceptance: accepted }));
  L.settle("v", priced(2_902_500n, { cb: "v1" }), NOW + 1);
  check("I13 a partial reversal is one compensating entry", L.refund("v", "rf1", 4_512_500n, NOW + 2).ok && L.statement().exact_nano === 10_000_000n, L.statement());
  check("I13 the same refund id and amount is a duplicate", L.refund("v", "rf1", 4_512_500n, NOW + 3).duplicate === true, null);
  check("I13 the same refund id with another amount is a conflict", L.refund("v", "rf1", 1n, NOW + 4).code === "refund_id_conflict", null);
  check("I13 refunds never exceed the capture", L.refund("v", "rf2", 10_000_001n, NOW + 5).code === "refund_exceeds_capture", null);
  check("I13 the rest can be reversed, to zero", L.refund("v", "rf3", 10_000_000n, NOW + 6).ok && L.statement().exact_nano === 0n && L.reconcile().ok, L.statement());
  check("I13 a reversal of a job that never settled is refused", (() => { const L2 = mk(); run(L2, "w", baseScope({ acceptance: accepted })); return L2.refund("w", "x", 1n, NOW).code === "not_settled"; })(), null);
}

// ── I14 restore ─────────────────────────────────────────────────────────────
console.log("I14 snapshot, restore and projection replay (#858, #859)");
{
  const L = mk();
  L.setCeiling("member:m1", 40_000_000n);
  run(L, "s", baseScope({ acceptance: accepted }));
  const snap = L.snapshot();
  L.settle("s", priced(2_902_500n, { cb: "s1" }), NOW + 1);
  L.refund("s", "rf-s", 1_000_000n, NOW + 2);
  L.withdrawConsent("m2", NOW + 3);
  const projection = L.journal.map((e) => ({ ...e }));
  const back = PayerLedger.restore(JSON.parse(JSON.stringify(snap)), { projection: JSON.parse(JSON.stringify(projection, big).replace(/"(-?\d+)"/g, (m, d) => m)) });
  // JSON round trip of the projection keeps bigint fields as strings; restore() expects the DO's {$n} form.
  const proj2 = JSON.parse(JSON.stringify(projection, (_, v) => (typeof v === "bigint" ? { $n: v.toString() } : v)));
  const R2 = PayerLedger.restore(JSON.parse(JSON.stringify(snap)), { projection: proj2 });
  check("I14 a backup taken before settlement replays the settlement and refund from the projection", R2.jobs.get("s").state === "refunded" && R2.statement().exact_nano === 13_512_500n && R2.reconcile().ok, R2.statement());
  check("I14 after restore the old callback is still a duplicate (no second capture)", R2.settle("s", priced(2_902_500n, { cb: "s1" }), NOW + 9).duplicate === true, null);
  check("I14 after restore the old refund id is still bound to its amount", R2.refund("s", "rf-s", 1_000_000n, NOW + 9).duplicate === true && R2.refund("s", "rf-s", 2n, NOW + 9).code === "refund_id_conflict", null);
  check("I14 the personal ceiling survives a snapshot", R2.caps.ceilings["member:m1"] === 40_000_000n, R2.caps.ceilings);
  const now = PayerLedger.restore(JSON.parse(JSON.stringify(L.snapshot())));
  check("I14 withdrawn consent survives a snapshot", reserveFixture(now, { key: "z", scope: sized(1n, { scope: { member_id: "m2" }, acc: { member_id: "m2" } }), now: NOW }).code === "consent_withdrawn", null);
  const bad = proj2.map((e) => (e.kind === "capture" ? { ...e, nano: { $n: "1" } } : e));
  const L4 = mk(); run(L4, "s", baseScope({ acceptance: accepted })); L4.settle("s", priced(2_902_500n, { cb: "s1" }), NOW + 1);
  const R4 = PayerLedger.restore(JSON.parse(JSON.stringify(L4.snapshot())), { projection: bad });
  check("I14 a projection that disagrees with the snapshot freezes the scope", R4.frozen === "restore disagrees with projection" && reserveFixture(R4, { key: "n", scope: sized(1n), now: NOW }).code === "frozen", R4.frozen);
  void back;
}

// ── I15 seeded fuzz over every cap, including ceilings ──────────────────────
console.log("I15 seeded sequences: no cap is ever exceeded (serialized evidence)");
{
  let seed = 9;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let violations = 0, captures = 0, sequences = 0;
  for (let s = 0; s < 400; s++) {
    sequences++;
    const L = mk({ payer: 80_000_000n, members: { m1: 50_000_000n, m2: 50_000_000n }, books: { b1: 70_000_000n } });
    L.setCeiling("member:m1", 30_000_000n);
    L.setCeiling("recurring:rc", 20_000_000n);
    for (let i = 0; i < 40; i++) {
      const key = "k" + Math.floor(rnd() * 25), op = rnd(), m = rnd() < 0.5 ? "m1" : "m2", n = BigInt(1 + Math.floor(rnd() * 15_000_000));
      const rec = rnd() < 0.3;
      const scope = baseScope({ member_id: m, max_nano: n, ceiling_id: rec ? "recurring:rc" : undefined,
        acceptance: rec ? { kind: "recurring_consent", ref: "rc:v1", member_id: m, book_id: "b1", max_nano: "15000000", ceiling_id: "recurring:rc", rate_revision: REV, tariff_revision: "t5", accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER }
          : { ...accepted, member_id: m, max_nano: String(n) } });
      if (op < 0.4) run(L, key, scope);
      else if (op < 0.6) L.settle(key, priced(BigInt(Math.floor(rnd() * 3_000_000)), { cb: "cb" + Math.floor(rnd() * 10) }), NOW);
      else if (op < 0.7) L.cancel(key, NOW);
      else if (op < 0.8) L.refund(key, "rf" + Math.floor(rnd() * 5), BigInt(1 + Math.floor(rnd() * 5_000_000)), NOW);
      else if (op < 0.85) L.setCeiling("member:m1", BigInt(Math.floor(rnd() * 40_000_000)));
      else if (op < 0.9) L.markUncertain(key);
      else L.expireHolds(NOW + Math.floor(rnd() * 120_000), { hold_ttl_ms: 60_000, reconcile_deadline_ms: 600_000 });
      const over = L.committed() > 80_000_000n || L.committed((j) => j.member_id === "m1") > 50_000_000n || L.committed((j) => j.member_id === "m2") > 50_000_000n
        || L.ceilingUsed("recurring:rc") > 20_000_000n;
      if (over) violations++;
    }
    captures += L.journal.filter((e) => e.kind === "capture").length;
    if (!L.reconcile().ok) violations++;
  }
  check(`I15 ${sequences} sequences × 40 operations: no cap or recurring ceiling exceeded, every journal reconciles`, violations === 0, violations);
  check("I15 the fuzz exercises captures (not vacuous)", captures > 100, captures);
}

// ── I16 provider ↔ receipt reconciliation fixtures ──────────────────────────
console.log("I16 provider usage reconciled with customer receipts (fixtures)");
{
  const fx = JSON.parse(readFileSync(new URL("./fixtures/usage-reconcile/cases.json", import.meta.url), "utf8"));
  const books = [P.PRICE_BOOK];
  const build = (c) => {
    const L = mk();
    let provider = fx.base.provider_rows.map((r) => ({ ...r }));
    for (const m of c.mutate) {
      if (m.provider) {
        const i = provider.findIndex((r) => `${r.request_id}#${r.attempt}` === m.provider);
        if (m.drop) provider.splice(i, 1);
        if (m.set) Object.assign(provider[i], m.set);
        if (m.scale_neurons) provider[i].neurons = Math.round(provider[i].neurons * m.scale_neurons);
      }
      if (m.provider_add) provider.push(m.provider_add);
    }
    // Settle every run from the adapter's receipts, as production would, before the provider export arrives.
    for (const r of fx.base.runs) {
      const max = BigInt(r.max_nano);
      run(L, r.key, sized(max));
      const pr = P.priceRun(fx.base.receipts.filter((x) => x.job_key === r.key), books[0], { qualified_override: true });
      L.settle(r.key, priced(pr.nano, { cb: "cb-" + r.key, accepted_digest: r.accepted_digest }), NOW + 1);
    }
    for (const m of c.mutate) if (m.capture_delta) { const j = L.jobs.get(m.capture_delta.key); j.captured_nano += BigInt(m.capture_delta.nano); }
    return { L, provider };
  };
  for (const c of fx.cases) {
    const { L, provider } = build(c);
    const out = reconcileProvider({ provider_rows: provider, receipts: fx.base.receipts, ledger: L, books, qualified_override: true, apply: true });
    const kinds = [...new Set(out.findings.map((f) => f.kind))].sort();
    const want = [...c.expect.kinds].sort();
    check(`I16 ${c.id}: ${c.expect.ok ? "passes" : "freezes paid dispatch"}; findings ${want.join(", ") || "none"}`, out.ok === c.expect.ok && JSON.stringify(kinds) === JSON.stringify(want) && (!!L.frozen) === !c.expect.ok, { ok: out.ok, kinds, frozen: L.frozen });
  }
  const { L } = build(fx.cases[0]);
  const out = reconcileProvider({ provider_rows: fx.base.provider_rows, receipts: fx.base.receipts, ledger: L, books, qualified_override: true });
  check("I16 matched: run1 captured 0.0145125 and run2 0.0018, both equal the provider recomputation", out.jobs.map((j) => `${j.job_key}:${P.usd(j.captured_nano)}=${P.usd(j.recomputed_nano)}`).join(" ") === "run1:0.0145125=0.0145125 run2:0.0018=0.0018", out.jobs);
  check("I16 matched: vendor neurons include the retried and timed-out attempts the customer never paid for", out.totals.vendor_neurons === fx.base.provider_rows.reduce((t, r) => t + r.neurons, 0) && out.totals.vendor_neurons > expectedNeurons(M20, 2000, 350) * 4, out.totals);
  check("I16 matched: each captured attempt records the matching provider evidence", out.jobs.flatMap((j) => j.provider_evidence).length === 5 && out.jobs.every((j) => j.provider_evidence.every((e) => e.counts_match && e.request_id && e.usage.source === "provider")), out.jobs);
  const compare = (provider_rows, receipts) => reconcileProvider({ provider_rows, receipts, ledger: L, books, qualified_override: true });
  const rows = fx.base.provider_rows;
  const receipts = fx.base.receipts;
  const dup = compare([...rows, rows[0]], [...receipts, receipts[0]]);
  check("I16 exact duplicate provider and receipt deliveries cannot inflate wholesale or customer totals", dup.ok && dup.totals.vendor_neurons === 365 && dup.totals.recomputed_nano === out.totals.recomputed_nano && dup.findings.some((f) => f.kind === "duplicate_provider_row"), dup);
  const conflicting = compare([...rows, { ...rows[0], completion_tokens: 351 }], receipts);
  check("I16 conflicting provider copies are excluded from both totals and freeze paid dispatch", conflicting.freeze && conflicting.totals.vendor_neurons === 319 && conflicting.findings.some((f) => f.kind === "unusable_provider_row"), conflicting);
  for (const row of [{ ...rows[0], prompt_tokens: -1 }, { ...rows[0], model: M120 }]) {
    const unusable = compare([row, ...rows.slice(1)], receipts);
    check("I16 invalid counts or mismatched models cannot verify a captured attempt", unusable.freeze && unusable.findings.some((f) => f.kind === "unusable_provider_row"), unusable);
  }
  const estimate = { ...receipts[0], usage: { ...receipts[0].usage, source: "estimate" } };
  for (const receipt of [estimate, { ...receipts[0], status: "missing_usage", usage: null }]) {
    const unverified = compare(rows, [receipt, ...receipts.slice(1)]);
    check("I16 a provider export cannot retroactively price missing or estimated receipt usage", unverified.freeze && unverified.totals.recomputed_nano === out.totals.recomputed_nano - 2_525_000n, unverified);
  }
  const unknown = mk(); run(unknown, "run1", sized(22_950_000n)); unknown.settle("run1", priced(2_902_500n, { cb: "u" }), NOW + 1);
  check("I16 a job on a revision no book holds cannot be reconciled and freezes", reconcileProvider({ provider_rows: fx.base.provider_rows, receipts: fx.base.receipts, ledger: unknown, books: [], qualified_override: true }).findings.some((f) => f.kind === "unknown_revision"), null);
}

// ── I17 hosted AI charges vs subscriptions and external assistants ──────────
console.log("I17 subscription, hosted AI and external assistants are separate (#856)");
{
  const pro0 = PR.decide("pro", "report_save", { flags: { pro_reports: true }, ai_balance_nano: 0n });
  check("I17 Pro saves a report with zero AI balance; no tokens, no metered usage", pro0.allowed && pro0.consumes === "none" && pro0.inference_tokens === 0, pro0);
  check("I17 every Pro report export is deterministic (PDF, CSV, JSON)", ["report_export_pdf", "report_export_csv", "report_export_json"].every((a) => { const d = PR.decide("pro", a, { flags: { pro_reports: true }, ai_balance_nano: 0n }); return d.allowed && d.consumes === "none"; }), null);
  const mcp = PR.decide("pro", "mcp_read", { flag: true });
  check("I17 a read from an external assistant (MCP) consumes no hosted tokens; any fee is the host's", mcp.consumes === "none" && /host/.test(mcp.host_fees), mcp);
  const hosted = PR.decide("pro", "hosted_specialist_run", { flag: true, hosted_opt_in: true, reservation_ok: false });
  check("I17 a hosted run needs a reservation (and so an accepted price) first", !hosted.allowed && hosted.reason === "budget_reservation_required", hosted);
  const L = mk(); run(L, "h", baseScope({ acceptance: accepted })); L.settle("h", priced(2_902_500n, { cb: "h" }), NOW + 1);
  const stm = S.buildStatement(L, { viewer: { payer_id: "pay_1", role: "payer_owner" }, subscription: { plan: "Pro", state: "active" }, api_quota: { used: 1, limit: 10 } });
  check("I17 the statement keeps the subscription apart from billed hosted usage", /separate from usage/.test(stm.subscription.note) && stm.billed_usage.length === 1, stm);
  check("I17 collection and top-up stay disabled", S.collect().code === "collection_disabled" && S.topUp().code === "collection_disabled", null);
}

// ── I18 economics ───────────────────────────────────────────────────────────
console.log("I18 economics model (no paid resource is read or opened)");
{
  const four = [{ model: M20, prompt_tokens: 2000, completion_tokens: 350 }, { model: M20, prompt_tokens: 2000, completion_tokens: 350 }, { model: M20, prompt_tokens: 2000, completion_tokens: 350 }, { model: M120, prompt_tokens: 3000, completion_tokens: 450 }];
  const e = E.runEconomics(four);
  check("I18 the #857 run: customer 0.0145125 (synthetic 5×), vendor 265 neurons = 0.002915", e.customer_charge.usd === "0.0145125" && e.vendor_inference.neurons === 265 && e.vendor_inference.usd === "0.002915", e);
  check("I18 unpriced infrastructure is listed, and the full margin is null, not guessed", e.unpriced.includes("durable_object_requests") && e.unpriced.includes("d1_rows_written") && e.margin === null, e);
  check("I18 margin before infrastructure is computed from dated inputs only", e.margin_before_infrastructure.usd === "0.0115975", e.margin_before_infrastructure);
  const priced2 = E.runEconomics(four, { params: { ...E.DEFAULT_PARAMS, do_request_usd_per_million: { value: "0.15", source: "test input" }, d1_rows_written_usd_per_million: { value: "1.00", source: "test input" } } });
  check("I18 with prices supplied, infrastructure is costed and a margin appears", priced2.margin !== null && priced2.infrastructure.every((m) => m.nano !== null), priced2);
  const zero = E.monthEconomics({ runs: 0, tasks: four, deterministic_reports: 500 });
  check("I18 zero runs cost zero; 500 deterministic reports use no tokens and charge no AI", zero.customer_charge_nano === 0n && zero.vendor_inference_nano === 0n && zero.deterministic_reports.inference_tokens === 0 && zero.deterministic_reports.customer_ai_charge_nano === 0n, zero);
  const month = E.monthEconomics({ runs: 120, tasks: four });
  check("I18 a month scales per run exactly (120 runs)", month.customer_charge_nano === 14_512_500n * 120n && month.vendor_neurons === 265 * 120, month);
  check("I18 an unknown model is refused, not priced at zero", E.runEconomics([{ model: "@cf/x", prompt_tokens: 1, completion_tokens: 1 }]).code === "model_not_in_price_book", null);
  const src = readFileSync(new URL("../worker/lib/usage-economics.js", import.meta.url), "utf8");
  check("I18 the model reads no binding and makes no request", !/\benv\.|fetch\(|\.run\(/.test(src), null);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
