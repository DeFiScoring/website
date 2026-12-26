// #860 quote/receipt/statement and #861 recurring AI review consent. Synthetic only; collection disabled.
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import * as S from "../worker/lib/usage-statement.js";
import * as R from "../worker/lib/recurring-review.js";
import * as P from "../worker/lib/usage-pricebook.js";
import * as A from "../worker/lib/price-acceptance.js";

let pass = 0, fail = 0;
const big = (_, v) => (typeof v === "bigint" ? String(v) : v);
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, big)}`); };
const M20 = "@cf/openai/gpt-oss-20b", M120 = "@cf/openai/gpt-oss-120b";
const NOW = Date.parse("2026-12-15T12:00:00Z");
// Three specialists on 20b and a 120b editor. Estimates reproduce the #857 example; caps give the 0.02295 maximum at 5×.
const tasks = [
  { task: "portfolio", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
  { task: "trade_flow", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
  { task: "source", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
  { task: "editor", model: M120, est_in: 3000, est_out: 450, max_in: 4200, max_out: 1160 },
];
const ctx = { payer_id: "pay_1", book_id: "b1", tariff_multiplier: 5, remaining_allowance_nano: 50_000_000n, now: NOW };

console.log("#860 quote before approval");
const q = S.buildQuote(tasks, ctx).quote;
check("estimate 0.0145125 and hard maximum 0.02295 (synthetic 5× tariff)", q.estimate.usd === "0.0145125" && q.maximum.usd === "0.02295", { e: q.estimate, m: q.maximum });
check("quote lists models, input/output rates, estimated counts, expiry, remaining allowance and a no-AI alternative", q.lines.every((l) => l.model && l.rates_usd_per_m.input && l.estimated_tokens.input) && q.expires_at && q.remaining_allowance.usd && /no model call/.test(q.no_ai_alternative), q);
check("quote refuses estimates above the maximum and malformed counts", S.buildQuote([{ ...tasks[0], est_in: 3001 }], ctx).code === "invalid_token_bounds" && S.buildQuote([{ ...tasks[0], max_out: -1 }], ctx).code === "invalid_token_bounds", null);
check("quote refuses a task without a name", ["", "  "].every((task) => S.buildQuote([{ ...tasks[0], task }], ctx).code === "invalid_quote_tasks"), null);
{
  const MODEL = tasks[0].model, code = (c) => { try { const r = S.buildQuote([tasks[0]], { ...ctx, ...c }); return r.ok ? "ok" : r.code; } catch (e) { return `threw ${e.message}`; } };
  const books = [{ [MODEL]: null }, { [MODEL]: {} }, { [MODEL]: { input_usd_per_m: "x", output_usd_per_m: "1" } }, { [MODEL]: { input_usd_per_m: -1, output_usd_per_m: 1 } }, { [MODEL]: { input_usd_per_m: "0.0001", output_usd_per_m: 1 } }].map((models) => code({ book: { revision: "r", models } }));
  check("a price book with a missing or unusable rate is refused with a code, never an exception", books.every((c) => c === "invalid_price_book"), books);
  const amounts = [["remaining_allowance_nano", ""], ["remaining_allowance_nano", true], ["remaining_allowance_nano", null], ["remaining_allowance_nano", 1e300], ["remaining_allowance_nano", "-1"], ["tariff_multiplier", true], ["tariff_multiplier", 0], ["tariff_multiplier", 1.5], ["ttl_ms", 10n], ["ttl_ms", "600"], ["ttl_ms", 0]].map(([k, v]) => code({ [k]: v }));
  check("a blank, true, rounded or negative allowance, multiplier or expiry is refused, not read as a number", amounts.every((c) => c === "invalid_quote_context"), amounts);
  check("an allowance of zero is an amount: the quote says it is not enough", S.buildQuote([tasks[0]], { ...ctx, remaining_allowance_nano: 0 }).quote.sufficient === false, null);
}
check("a sub-cent estimate is labelled, not shown as free", S.buildQuote([tasks[0]], { ...ctx, tariff_multiplier: 1 }).quote.estimate.label === "less than one cent", null);
const tight = S.buildQuote(tasks, { ...ctx, remaining_allowance_nano: 12_000_000n }).quote;
check("insufficient capacity: a smaller fresh quote that fits is offered, plus the included calculation", !tight.sufficient && tight.smaller_quote && BigInt(tight.smaller_quote.maximum.nano) <= 12_000_000n && tight.offer === "smaller_quote_or_included_calculation", tight);
check("with almost nothing left only the included calculation is offered", S.buildQuote(tasks, { ...ctx, remaining_allowance_nano: 1n }).quote.offer === "included_calculation_only", null);

console.log("#860 receipt after the run");
const L = fixturePayerLedger({ payer_id: "pay_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { b1: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n });
const sc = { member_id: "m1", book_id: "b1", tariff_revision: "t5", rate_revision: P.PRICE_BOOK.revision, policy_version: "pol-3", membership_version: 1, current_membership_version: 1, quote_expires_at: NOW + 600_000, period: "2026-12", max_nano: BigInt(q.maximum.nano), plan_hash: "p" };
// The run's hold is made against the quote the member saw and explicitly accepted.
sc.acceptance = A.acceptQuote(q, { member_id: "m1", tariff_revision: "t5", now: NOW, confirmed: true, shown_digest: A.quoteDigest(q) }).acceptance;
// Other reservations below stand for separately accepted quotes of their own size.
const own = (s) => ({ ...s, acceptance: { ...s.acceptance, ref: "fixture-quote", max_nano: String(s.max_nano) } });
reserveFixture(L, { key: "run1", scope: sc, now: NOW }); L.allocate("run1", [{ task: "all", max_nano: BigInt(q.maximum.nano) }]); L.dispatch("run1");
const rc = (id, task, model, i, o, extra = {}) => ({ request_id: id, attempt: 1, model, status: "complete", usage: { prompt_tokens: i, completion_tokens: o, source: "provider" }, rate_revision: P.PRICE_BOOK.revision, task, ...extra });
const receipts = [rc("r1", "portfolio", M20, 2000, 350), rc("r2", "trade_flow", M20, 2000, 350, { attempt: 1, status: "retried" }), rc("r2", "trade_flow", M20, 2000, 350, { attempt: 2 }), rc("r3", "source", M20, 2000, 350), rc("r4", "editor", M120, 3000, 450)];
const priced = P.priceRun(receipts, P.PRICE_BOOK, { qualified_override: true });
priced.lines.forEach((l, i) => { l.usage = receipts[i].usage; });
const settle = L.settle("run1", { nano: priced.nano, accepted_digest: "sha256:accepted", rate_revision: P.PRICE_BOOK.revision, callback_id: "cb" }, NOW + 60_000);
const taskOf = (id) => receipts.find((r) => r.request_id === id).task;
const receipt = S.buildReceipt(q, { lines: priced.lines, taskOf, settle, price_version: P.PRICE_BOOK.revision });
check("receipt: three specialists, a shared editor, a waived internal retry", receipt.specialists.length === 3 && receipt.shared_editor.task === "editor" && receipt.waived_attempts.length === 1 && receipt.waived_attempts[0].reason.includes("retry"), receipt);
check("billable total 0.0145125 carries no sub-cent label (it is above one cent); unused hold 0.0084375", receipt.billable_total.usd === "0.0145125" && receipt.billable_total.label === null && receipt.unused_hold.usd === "0.0084375", receipt);
check("final price version is stated", receipt.final_price_version === P.PRICE_BOOK.revision, null);
const specialistsSum = receipt.specialists.reduce((t, s) => t + BigInt(s.nano), 0n) + BigInt(receipt.shared_editor.nano);
check("per-specialist amounts add up to the billable total", specialistsSum === BigInt(receipt.billable_total.nano), specialistsSum);
const incompleteCounts = S.buildReceipt(q, { lines: [{ ...priced.lines[0], usage: { prompt_tokens: 2000 } }], taskOf, settle, price_version: P.PRICE_BOOK.revision });
check("receipt keeps a missing reported counter unknown and allows a run without an editor", incompleteCounts.specialists[0].input_tokens === 2000 && incompleteCounts.specialists[0].output_tokens === null && incompleteCounts.shared_editor === null, incompleteCounts);

console.log("#860 statement states");
reserveFixture(L, { key: "pending", scope: own({ ...sc, max_nano: 1_000_000n }), now: NOW }); L.allocate("pending", [{ task: "a", max_nano: 1_000_000n }]); L.dispatch("pending"); L.markUncertain("pending");
reserveFixture(L, { key: "canceled", scope: own({ ...sc, max_nano: 1_000_000n }), now: NOW }); L.cancel("canceled", NOW + 1);
const dupReserve = reserveFixture(L, { key: "run1", scope: sc, now: NOW });
const capHit = reserveFixture(L, { key: "huge", scope: own({ ...sc, max_nano: 59_000_000n }), now: NOW });
L.withdrawConsent(sc.member_id, NOW);
const revoked = reserveFixture(L, { key: "nogrant", scope: sc, now: NOW });
L.refund("run1", "rf-1", 1_000_000n, NOW + 2);
const owner = { payer_id: "pay_1", role: "payer_owner" };
const stm = S.buildStatement(L, { viewer: owner, subscription: { plan: "Pro", state: "active" }, api_quota: { used: 120, limit: 1000 }, credits_nano: 0n,
  invoices: [{ id: "inv-synthetic-1" }], disputes: [{ job_id: L.jobs.get("run1").job_id, reference: "DSP-0001", state: "open" }] });
check("subscription, API data quota, held amount, billed usage, credits and outstanding invoice are separate lines", stm.subscription && stm.api_data_quota.billed === false && stm.held && stm.billed_usage.length === 2 && stm.credits && stm.outstanding_invoices[0].state === "unknown", stm);
check("pending reconciliation is shown on the held line", stm.held.pending_reconciliation.length === 1, stm.held);
check("duplicate request returns the original job (no new line)", dupReserve.replay === true && stm.billed_usage.filter((l) => l.kind === "billed_usage").length === 1, null);
check("cap reached and grant revoked are refused before any spend", capHit.code === "over_member_cap" && revoked.code === "consent_withdrawn", { capHit, revoked });
check("a canceled job has no billed line", !stm.billed_usage.some((l) => l.job_id === L.jobs.get("canceled").job_id), null);
check("disputed line carries its reference; reversal is its own undisputed line", stm.billed_usage[0].disputed.reference === "DSP-0001" && stm.billed_usage[1].kind === "reversal" && stm.billed_usage[1].disputed === null, stm.billed_usage);
check("statement total: exact 0.0135125, rounded 0.01 at the boundary only", stm.total.exact.usd === "0.0135125" && stm.total.rounded_usd === "0.01", stm.total);
const csv = S.statementCsv(stm);
check("statement download (CSV) includes every line and both totals", csv.split("\n").length === 6 && /total_exact,,0\.0135125/.test(csv) && /DSP-0001/.test(csv), csv);
const other = S.buildStatement(L, { viewer: { payer_id: "pay_2", role: "payer_owner" }, subscription: {}, api_quota: {} });
const viewerRole = S.buildStatement(L, { viewer: { payer_id: "pay_1", role: "report_viewer" }, subscription: {}, api_quota: {} });
check("a different payer and a report viewer see no financial details", !other.ok && !viewerRole.ok && !JSON.stringify(other).includes("0.01") && !("billed_usage" in viewerRole), { other, viewerRole });
check("automatic collection and top-up are disabled", S.collect().code === "collection_disabled" && S.topUp().code === "collection_disabled" && /disabled/.test(stm.collection), null);

console.log("#861 consent changes");
const base = { consent_id: "c1", version: 1, book_id: "b1", book_version: 4, payer_id: "pay_1", models: [M20], max_per_run_nano: "22950000", period_ceiling_nano: "100000000",
  weekday: "mon", local_time: "09:00", timezone: "America/New_York", end_date: "2027-06-30", data_categories: ["positions", "flows"], rate_revision: "r1" };
check("a valid consent", R.validateConsent(base).ok, R.validateConsent(base));
check("per-run max above the period ceiling is refused", R.validateConsent({ ...base, max_per_run_nano: "200000000" }).code === "run_max_above_ceiling", null);
check("invalid dates, empty scope and nonpositive or malformed caps cannot be accepted", [
  { end_date: "2027-02-29" }, { models: [] }, { data_categories: [] }, { max_per_run_nano: "0" }, { period_ceiling_nano: "1.5" },
].every((change) => !R.validateConsent({ ...base, ...change }).ok), null);
check("changing the displayed scope invalidates the confirmation digest", A.acceptRecurring({ ...base, data_categories: ["positions"] }, {
  member_id: "m1", tariff_revision: "t1", now: NOW, confirmed: true, shown_digest: A.recurringDigest(base),
}).code === "consent_changed_since_shown", null);
const rates = (rev) => ({ r1: 1, r2: 2 }[rev]);
for (const [name, change, reason] of [["wider data scope", { data_categories: ["positions", "flows", "news"] }, "wider_data_scope"], ["higher cap", { max_per_run_nano: "30000000" }, "higher_run_cap"], ["price increase", { rate_revision: "r2" }, "price_increase"], ["added model", { models: [M20, M120] }, "wider_model_set"]]) {
  const r = R.changeNeedsConfirmation(base, { ...base, ...change }, rates);
  check(`${name} needs a new confirmation`, r.required && r.reasons.includes(reason), r);
}
check("a narrower change does not", !R.changeNeedsConfirmation(base, { ...base, data_categories: ["positions"] }, rates).required, null);

console.log("#861 schedule: duplicates, DST, restore, missed runs");
let reserves = 0;
const env = (o = {}) => ({ grants_ok: true, plan_ok: true, book_version: 4, billing_evidence_ok: true, data_ok: true, budget_ok: true,
  reserve: (key) => { reserves++; return { ok: true, job: { job_id: "run_" + key } }; }, ...o });
const mon = Date.parse("2026-12-14T14:00:00Z");   // Monday 09:00 New York (EST)
let st = R.emptyScheduleState(); st.last_tick = mon - 60_000;
const t1 = R.tick(st, base, env({ now: mon + 60_000 }));
const t2 = R.tick(st, base, env({ now: mon + 60_000 }));
const t3 = R.tick({ ...st, last_tick: mon - 3_600_000 }, base, env({ now: mon + 120_000 }));
check("one paid review in the period; a repeated clock event is a no-op", t1.action === "reserved" && t2.action === "none" && reserves === 1, { t1, t2 });
check("a restored job (older last_tick, same claims) cannot claim the period again", t3.reason === "period_already_claimed" && reserves === 1, t3);
const reconfirmedWeek = { ...st, last_tick: mon - 60_000 };
const duplicateVersion = R.tick(reconfirmedWeek, { ...base, version: 2 }, env({ now: mon + 60_000 }));
const legacy = { ...R.emptyScheduleState(), last_tick: mon - 60_000, claimed: new Map([[`c1:v1:${R.periodKey(mon, base.timezone)}`, { at: mon }]]) };
const duplicateLegacy = R.tick(legacy, { ...base, version: 3 }, env({ now: mon + 60_000 }));
check("a new consent version cannot reopen a claimed week, including legacy snapshot keys", duplicateVersion.reason === "period_already_claimed" && duplicateLegacy.reason === "period_already_claimed" && reserves === 1, { duplicateVersion, duplicateLegacy });
const recovered = R.tick(R.emptyScheduleState(), base, env({ now: mon, reserve: () => ({ ok: true, replay: true, job: { job_id: "durable-job" } }) }));
check("an existing hold recovered after a lost cursor produces no second dispatch effect", recovered.action === "none" && recovered.reason === "period_already_reserved", recovered);
check("the generated draft is unissued and unsent", st.drafts.every((d) => !d.issued && !d.sent), st.drafts);
const occ = R.occurrences({ ...base, weekday: "sun", local_time: "02:30" }, Date.parse("2027-03-13T00:00:00Z"), Date.parse("2027-03-16T00:00:00Z"));
check("spring-forward: the nonexistent 02:30 runs once and is displayed at 03:00 local", occ.length === 1 && occ[0].adjusted === "nonexistent_time_moved" && /03:00 America\/New_York/.test(occ[0].local) && new Date(occ[0].utc).toISOString() === "2027-03-14T07:00:00.000Z", occ);
const fb = R.occurrences({ ...base, weekday: "sun", local_time: "01:30" }, Date.parse("2026-10-31T00:00:00Z"), Date.parse("2026-11-03T00:00:00Z"));
check("fall-back: the repeated 01:30 runs once", fb.length === 1, fb);
const halfHour = R.zonedToUtc(2027, 4, 4, 1, 45, "Australia/Lord_Howe");
check("a thirty-minute fold chooses the first occurrence", halfHour.adjusted === "repeated_time_first" && new Date(halfHour.utc).toISOString() === "2027-04-03T14:45:00.000Z", halfHour);
check("authority includes the entire local end date", new Date(R.consentEndsAt({ ...base, end_date: "2027-06-30" })).toISOString() === "2027-07-01T04:00:00.000Z", null);
reserves = 0;
const stMiss = R.emptyScheduleState(); stMiss.last_tick = Date.parse("2026-11-20T00:00:00Z");
const burst = R.tick(stMiss, base, env({ now: mon + 60_000 }));
check("after three missed weeks only one run happens (no catch-up burst)", reserves === 1 && burst.skipped.length >= 2, burst);
const missed = R.emptyScheduleState(); missed.last_tick = mon - 60_000;
const missedSunday = R.tick(missed, { ...base, weekday: "sun" }, env({ now: mon + 7 * 86_400_000 + 60_000 }));
check("an elapsed week never starts a paid review in the following week", missedSunday.reason === "missed_period" && reserves === 1, missedSunday);

console.log("#861 pauses and depleted budget");
for (const [name, o, reason] of [["downgrade", { plan_ok: false }, "plan_downgraded"], ["withdrawn permission", { grants_ok: false }, "permission_withdrawn"], ["denied data", { data_ok: false }, "data_denied"], ["changed book", { book_version: 5 }, "book_changed"], ["missed billing evidence", { billing_evidence_ok: false }, "billing_evidence_missing"]]) {
  const s = R.emptyScheduleState(); s.last_tick = mon - 60_000;
  const r = R.tick(s, base, env({ now: mon + 60_000, ...o }));
  check(`${name} pauses the schedule`, r.action === "paused" && s.paused_reason === reason, r);
  check(`resuming after ${name} needs reconfirmation`, R.resume(s).code === "reconfirmation_required" && R.resume(s, { reconfirmed: true }).ok, null);
}
const ended = R.emptyScheduleState();
check("after the end date nothing runs", R.tick(ended, { ...base, end_date: "2026-12-01" }, env({ now: mon + 60_000 })).reason === "end_date" && ended.status === "ended", null);
reserves = 0;
const dep = R.emptyScheduleState(); dep.last_tick = mon - 60_000;
const d1 = R.tick(dep, base, env({ now: mon + 60_000, budget_ok: false }));
R.tick(dep, base, env({ now: mon + 120_000, budget_ok: false }));
check("depleted budget: AI skipped, alerts continue, draft kept, no reservation", d1.action === "ai_skipped" && d1.alerts === "continued" && dep.drafts.length === 1 && dep.drafts[0].ai_section.state === "skipped" && reserves === 0, d1);
check("exactly one nonbillable notice for the period", dep.notices.length === 1 && dep.notices[0].billable === false, dep.notices);

console.log("#861 preview, pause, resume, cancel");
const pv = R.emptyScheduleState();
const nx = R.nextEligible(pv, base, mon - 86_400_000);
check("preview shows the next eligible local occurrence", nx.next && /2026-12-14 09:00 America\/New_York/.test(nx.next.local), nx);
R.pause(pv);
check("paused: no next occurrence; user pause resumes without reconfirmation", R.nextEligible(pv, base, mon).next === null && R.resume(pv).ok, null);
R.cancel(pv);
check("canceled: tick does nothing", R.tick(pv, base, env({ now: mon + 60_000 })).action === "none", null);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
