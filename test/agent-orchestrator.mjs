import { fixturePayerLedger } from "./fixtures/hosted-authorization.mjs";
import { SOURCES as NEWS_SOURCES } from '../assets/js/pro/news-samples.js';
import { reviewedNews } from './fixtures/portfolio/agent-news.mjs';
// #862 frozen plan, #863 orchestrator with a mock Workers AI binding, #864 claim verification. Synthetic only.
import * as A from "../worker/lib/agent-plan.js";
import * as O from "../worker/lib/agent-orchestrator.js";
import * as C from "../worker/lib/claim-verify.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { payerLedgerClient } from "../worker/lib/payer-ledger-client.js";
import { createBookRegistry, PRICE_BOOK } from "../worker/lib/usage-pricebook.js";
import { quoteAnalysisPlan } from "../worker/lib/agent-quote.js";
import { acceptQuote, quoteDigest } from "../worker/lib/price-acceptance.js";
import { hashOf } from "../worker/lib/pi-hash.js";

let pass = 0, fail = 0;
const big = (_, v) => (typeof v === "bigint" ? String(v) : v);
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, big)}`); };
const NOW = Date.parse("2026-12-15T12:00:00Z");
const DAY = 86_400_000;
const M20 = "@cf/openai/gpt-oss-20b", M120 = "@cf/openai/gpt-oss-120b";
const view = { book_id: "book_north", view_hash: "sha256:view-7", membership_version: 7, cutoff: NOW, policy_revision: "pol-3", status: "complete" };
const pin = { book_id: "book_north", view_hash: "sha256:view-7", cutoff: NOW, scenario: "collateral −15%", membership_version: 7, policy_revision: "pol-3", consent_version: 3 };
const facts = {
  book_id: "book_north", cutoff: NOW,
  loans: { "acct-A": { hf: "1.25" }, "acct-B": { hf: "0.8" } },
  pnl: { net: "17.4", internal_transfers: "200" },
  prices: { ETH: "2500" },
  exposure: { net: "4100" },
  governance: { "prop-9": { state: "proposed" } },
  sources: {
    "src-1": { origin: "wire-A", as_of: NOW - DAY }, "src-2": { origin: "wire-A", as_of: NOW - DAY }, "src-3": { origin: "desk-B", as_of: NOW - DAY },
    "src-old": { origin: "desk-C", as_of: NOW - 30 * DAY }, "src-nolicence": { origin: "desk-D", as_of: NOW - DAY, allowed_use: false },
  },
  coverage_statement: "Coverage: 2 of 3 positions assessed; P-03 on Base not supported.",
  abstentions: ["P-02 (oracle price missing)"],
};
const good = {
  portfolio: { claims: [{ id: "p1", kind: "health_factor", account_scope: "acct-B", value: "0.8", direction: "higher_is_safer", book_id: "book_north", sources: [] }], summary: "" },
  trade_flow: { claims: [{ id: "f1", kind: "net_pnl", value: "17.4", book_id: "book_north", sources: [] }], summary: "" },
  source: { claims: [{ id: "s1", kind: "source_consensus", topic: "depeg", book_id: "book_north", sources: ["src-1", "src-3"] }], summary: "" },
  editor: { claims: [], summary: "Account B is breached at 0.8; net P&L is 17.4." },
};
function mock({ outputs = good, usage = { prompt_tokens: 2000, completion_tokens: 350 }, behaviour = {} } = {}) {
  const b = { calls: [], log: new Map(), async run(model, input, { signal }) {
    const raw = JSON.parse(input.messages.find((m) => m.role === "user").content);
    const body = raw.untrusted_evidence ? { ...raw, input: raw.untrusted_evidence } : raw;
    const task = body.approved ? "editor" : body.input.measures ? "portfolio" : body.input.flows ? "trade_flow" : "source";
    b.calls.push({ model, task, body });
    if (behaviour[task]) return behaviour[task]({ model, signal, body });
    return { choices: [{ message: { content: JSON.stringify(outputs[task]) }, finish_reason: "stop" }], usage: task === "editor" ? { prompt_tokens: 3000, completion_tokens: 450 } : usage };
  }, lookup(id) { return b.log.get(id) || null; } };
  return b;
}
const mkLedger = () => fixturePayerLedger({ payer_id: "pay_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n });
// Explicit price acceptance (worker/lib/price-acceptance.js, #984): fixtures accept exactly the scope they reserve,
// unless a test passes its own `acceptance` (null for none).
const accepted = (s) => ("acceptance" in s ? s : { ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id,
  max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER } });
const scope = (o = {}) => accepted({ member_id: "m1", book_id: "book_north", tariff_revision: "t5", rate_revision: PRICE_BOOK.revision, policy_version: "pol-3", membership_version: 7, current_membership_version: 7,
  quote_expires_at: NOW + 600_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: "p", ...o });
const inputs = { pin, portfolio_measures: { hf: { "acct-A": "1.25", "acct-B": "0.8" } }, reconciled_ledger: { net: "17.4" }, dated_claims: [{ id: "c1", source: "src-1" }, { id: "c2", source: "src-3" }] };
const news = reviewedNews(view, inputs.dated_claims);
const planFor = (o, context = news) => A.compilePlan({ view, consent_version: 3, model: M20, scenario: "collateral −15%", ...o }, context, { trace: { ...pin, digest: hashOf(inputs.reconciled_ledger) } }).plan;
const panel = planFor({ mode: "panel", specialists: ["portfolio", "trade_flow", "source"], editor: true });
const single = planFor({ mode: "single", specialists: ["portfolio"] });
const base = (o = {}) => {
  const ctx = { plan: panel, quote_key: "q1", scope: scope(), ledger: mkLedger(), binding: mock(), inputs, reviewedNews: news, ledgerFacts: facts,
    current_view: view, epoch: 1, currentEpoch: () => 1, deterministic: "Deterministic: account B HF 0.8 (breached); account A 1.25.", now: NOW, timeout_ms: 30, qualified_override: true, ...o };
  ctx.scope = { ...ctx.scope, plan_hash: ctx.plan.plan_hash,
    acceptance: ctx.scope.acceptance && { ...ctx.scope.acceptance, plan_hash: ctx.plan.plan_hash } };
  return ctx;
};

console.log("#862 one book and one revision for every task");
check("every task carries the same book, revision, cutoff and scenario pin", panel.tasks.every((t) => t.pin.book_id === "book_north" && t.pin.view_hash === "sha256:view-7" && t.pin.cutoff === NOW && t.pin.scenario === "collateral −15%"), panel.tasks.map((t) => t.pin));
check("a task input from another revision is refused", A.checkTaskPin(panel, "portfolio", { pin: { ...pin, view_hash: "sha256:view-8" } }).code === "pin_mismatch", null);
check("a task input for another book is refused", A.checkTaskPin(panel, "portfolio", { pin: { ...pin, book_id: "book_south" } }).field === "book_id", null);
check("a task input with a different membership, policy or consent is refused", Object.entries({ membership_version: 8, policy_revision: "pol-4", consent_version: 4 })
  .every(([field, value]) => A.checkTaskPin(panel, "portfolio", { pin: { ...pin, [field]: value } }).field === field), null);
check("a different book makes the plan invalid", A.planStillValid(panel, { ...view, book_id: "book_south", consent_version: 3 }).changed.includes("book changed"), null);
const swapped = await O.runPlan(O.emptyRunStore(), base({ current_view: { ...view, view_hash: "sha256:view-8", consent_version: 3 } }));
check("replaced evidence halts the run before any reservation or call", swapped.status === "halted" && swapped.reason === "plan_invalid" && swapped.deterministic, swapped);
const bound = base({ current_view: { ...view, consent_version: 3 } });
bound.scope.acceptance.plan_hash = single.plan_hash;
const wrongQuote = await O.runPlan(O.emptyRunStore(), bound);
check("an acceptance from a different plan cannot start a hold or inference", wrongQuote.reason === "quote_for_different_plan" && bound.ledger.jobs.size === 0 && bound.binding.calls.length === 0, wrongQuote);
const changedTrace = base({ current_view: { ...view, consent_version: 3 }, inputs: { ...inputs, reconciled_ledger: { net: "18.0" } } });
const traceResult = await O.runPlan(O.emptyRunStore(), changedTrace);
check("replacing the pinned trade trace requires a new plan before reservation", traceResult.reason === "trace_changed" && changedTrace.ledger.jobs.size === 0 && changedTrace.binding.calls.length === 0, traceResult);
const pinRun = await O.runPlan(O.emptyRunStore(), base({ current_view: { ...view, consent_version: 3 }, inputs: { ...inputs, pin: { ...pin, scenario: "collateral −20%" } } }));
check("inputs pinned to a different scenario make every task unavailable; nothing is charged", pinRun.tasks.every((t) => t.state === "unavailable" && t.reason === "pin_mismatch") && pinRun.charge.charged_nano === 0n, pinRun.tasks);

console.log("#863 one specialist and the 3 + 1 panel");
const cv = { ...view, consent_version: 3 };
{
  const now = NOW + 2 * DAY;
  const later = { ...PRICE_BOOK, revision: "synthetic-agents-later", effective_from: new Date(NOW + DAY).toISOString(),
    models: { ...PRICE_BOOK.models, [M20]: { input_usd_per_m: "0.40", output_usd_per_m: "0.60", qualified: false } } };
  const registry = createBookRegistry([PRICE_BOOK, later]);
  const { plan } = A.compilePlan({ view, mode: "single", specialists: ["portfolio"], model: M20, consent_version: 3, scenario: pin.scenario }, null, { registry, now });
  const { quote } = quoteAnalysisPlan(plan, { payer_id: "pay_1", current_view: cv, registry, now, tariff_multiplier: 5n, remaining_allowance_nano: 60_000_000n });
  const { acceptance } = acceptQuote(quote, { member_id: "m1", tariff_revision: "t5", now, confirmed: true, shown_digest: quoteDigest(quote) });
  const booked = scope({ acceptance, rate_revision: plan.rate_revision, max_nano: BigInt(quote.maximum.nano), quote_expires_at: Date.parse(quote.expires_at) });
  const ledger = mkLedger();
  const run = await O.runPlan(O.emptyRunStore(), base({ plan, ledger, current_view: cv, registry, now, scope: booked }));
  const usage = ledger.journal.find((event) => event.kind === "usage");
  check("a later registry revision is quoted, accepted, recorded on the attempt, and charged at those rates", run.calls === 1
    && quote.maximum.nano === "14400000" && run.charge?.charged_nano === 5_050_000n
    && usage?.attempts[0].rate_revision === later.revision && ledger.reconcile().ok, { run, usage });
}
const b1 = mock();
const s1 = await O.runPlan(O.emptyRunStore(), base({ plan: single, binding: b1, current_view: cv }));
check("single specialist: one call on the selected model", s1.calls === 1 && b1.calls.length === 1 && b1.calls[0].model === M20, b1.calls.map((c) => c.task));
check("single specialist: accepted and charged once (5 × 2,000/350 on 20b)", s1.charge.charged_nano === 5n * (2000n * 200n + 350n * 300n), s1.charge);
const b2 = mock();
const L2 = mkLedger();
const p1 = await O.runPlan(O.emptyRunStore(), base({ binding: b2, ledger: L2, current_view: cv }));
check("panel: exactly four calls (three specialists + editor) on the plan's model", p1.calls === 4 && b2.calls.every((c) => c.model === M20), b2.calls.map((c) => c.task));
check("each specialist received only its scoped input", b2.calls.find((c) => c.task === "portfolio").body.input.measures && !b2.calls.find((c) => c.task === "portfolio").body.input.flows && b2.calls.find((c) => c.task === "source").body.input.claims.length === 2, null);
check("the editor saw only approved structured outputs", b2.calls.find((c) => c.task === "editor").body.approved.every((a) => a.claims.every((c) => ["p1", "f1", "s1"].includes(c.id))), b2.calls.find((c) => c.task === "editor").body);
check("the narrative carries the code-inserted coverage and abstention statements", /Coverage: 2 of 3/.test(p1.narrative) && /Not assessed: P-02/.test(p1.narrative), p1.narrative);
check("every output is recorded with run, sources, model, schema, receipt and digest", p1.records.length === 4 && p1.records.every((r) => r.run && r.model && r.schema === O.OUTPUT_SCHEMA && r.receipt && /^sha256:/.test(r.result_digest)), p1.records);
const store = O.emptyRunStore();
const b3 = mock();
const L3 = mkLedger();
const first = await O.runPlan(store, base({ binding: b3, ledger: L3, current_view: cv }));
const again = await O.runPlan(store, base({ binding: b3, ledger: L3, current_view: cv }));
check("resuming the same quote returns the stored result: no new call, no second charge", again.resumed && b3.calls.length === 4 && L3.statement().exact_nano === first.charge.charged_nano, { calls: b3.calls.length });

console.log("#858 asynchronous payer authority and dispatch");
const unavailableBinding = mock();
const unavailableRun = await O.runPlan(O.emptyRunStore(), base({ plan: single, current_view: cv, ledger: payerLedgerClient(null, "pay_1"), binding: unavailableBinding }));
check("unavailable payer authority fails before model dispatch", unavailableRun.reason === "authority_unavailable" && unavailableBinding.calls.length === 0, unavailableRun);
const remoteOf = (l) => ({ hostedEntitlement: async (s) => l.hostedEntitlement(s), reserve: async (a) => l.reserve(a), allocate: async (k, t) => l.allocate(k, t), dispatch: async (k) => l.dispatch(k), settle: async (k, p, n) => l.settle(k, p, n), markUncertain: async (k) => l.markUncertain(k) });
const authorityLedger = mkLedger();
let omitSettlementReply = true;
const remote = {
  hostedEntitlement: async (s) => authorityLedger.hostedEntitlement(s),
  reserve: async (args) => authorityLedger.reserve(args),
  allocate: async (key, tasks) => authorityLedger.allocate(key, tasks),
  dispatch: async (key) => authorityLedger.dispatch(key),
  async settle(key, priced, now) {
    const result = authorityLedger.settle(key, priced, now);
    if (omitSettlementReply) {
      omitSettlementReply = false;
      return { ok: false, code: "authority_unavailable" };
    }
    return result;
  },
};
let signalStarted, finishModel;
const modelStarted = new Promise((resolve) => { signalStarted = resolve; });
const modelResult = new Promise((resolve) => { finishModel = resolve; });
const gated = mock({ behaviour: { portfolio: () => { signalStarted(); return modelResult; } } });
const asyncStore = O.emptyRunStore();
const asyncContext = base({ plan: single, current_view: cv, ledger: remote, binding: gated, timeout_ms: 1000 });
const running = O.runPlan(asyncStore, asyncContext);
await modelStarted;
const overlap = await O.runPlan(asyncStore, asyncContext);
check("inference begins after dispatch and overlapping requests cannot repeat it", authorityLedger.jobs.get("q1")?.state === "dispatched" && overlap.status === "already_running" && gated.calls.length === 1, overlap);
finishModel({ choices: [{ message: { content: JSON.stringify(good.portfolio) }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 350 } });
const pending = await running;
const recovered = await O.runPlan(asyncStore, asyncContext);
check("a lost settlement reply retries the same capture without repeating the model call", pending.status === "settlement_pending" && recovered.charge?.charged_nano === 2_525_000n && gated.calls.length === 1 && authorityLedger.journal.filter((entry) => entry.kind === "capture").length === 1, { pending, recovered });

{
  // A member withdraws while the panel is running: no further call, no charge, no hold left open.
  let record = { account_kind: "pro", flag: true, hosted_opt_in: true, policy_version: "pol-3", version: 1 };
  const ledger = new PayerLedger({ payer_id: "pay_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-3", tariff_multiplier: 5n }, { readHostedAuthority: () => record });
  const store = O.emptyRunStore(), binding = mock({ behaviour: { portfolio: () => new Promise(() => {}) } });
  const ctx = base({ current_view: cv, ledger: remoteOf(ledger), binding });
  const before = await O.runPlan(store, ctx);
  const calls = binding.calls.length;
  record = { ...record, hosted_opt_in: false, version: 2 };
  const fresh = await O.runPlan(store, { ...ctx, quote_key: "q2" });
  const after = await O.runPlan(store, ctx);
  check("a withdrawal stops a new run, and a run in progress makes no further call and closes its hold",
    fresh.reason === "separate_opt_in_required" && binding.calls.length === calls && before.status === "uncertain" && after.reason === "entitlement_lost" && after.charge.charged_nano === 0n && ledger.committed() === 0n && ledger.reconcile().ok, { before, fresh, after, committed: String(ledger.committed()) });
}

console.log("#863 forbidden output, envelope, epoch");
const evil = await O.runPlan(O.emptyRunStore(), base({ plan: single, current_view: cv, binding: mock({ outputs: { ...good, portfolio: { claims: [], actions: [{ transfer: "all" }] } } }) }));
check("an output that asks to act (transfer/approve) is rejected and not charged", evil.tasks[0].state === "rejected" && evil.tasks[0].reason === "forbidden_field_actions" && evil.charge.charged_nano === 0n, evil.tasks);
const toolcall = await O.runPlan(O.emptyRunStore(), base({ plan: single, current_view: cv, binding: mock({ outputs: { ...good, portfolio: { claims: [], tool_calls: [{ name: "fetch_url" }] } } }) }));
check("an unmanaged tool call in output is rejected", toolcall.tasks[0].reason === "forbidden_field_tool_calls", toolcall.tasks);
const fat = await O.runPlan(O.emptyRunStore(), base({ plan: single, current_view: cv, binding: mock({ usage: { prompt_tokens: 7000, completion_tokens: 350 } }) }));
check("a call over its token envelope is rejected and not charged", fat.tasks[0].reason === "token_envelope_exceeded" && fat.charge.charged_nano === 0n, fat);
let epoch = 1;
const be = mock({ behaviour: { portfolio: () => { epoch = 2; return { choices: [{ message: { content: JSON.stringify(good.portfolio) }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 350 } }; } } });
const supersededLedger = mkLedger();
const ep = await O.runPlan(O.emptyRunStore(), base({ binding: be, current_view: cv, currentEpoch: () => epoch, ledger: supersededLedger }));
check("a superseded epoch halts later tasks", ep.status === "halted" && ep.reason === "superseded_epoch" && be.calls.length === 1, { status: ep.status, calls: be.calls.map((c) => c.task) });
check("accepted work withheld after an epoch change is waived and recorded as provider usage", ep.charge.charged_nano === 0n && ep.charge.reason === "output not delivered" && supersededLedger.journal.find((e) => e.kind === "usage").attempts[0].vendor_neurons === 46, ep.charge);
const revokedLedger = mkLedger();
const settleBeforeRevocation = revokedLedger.settle.bind(revokedLedger);
revokedLedger.settle = (key, priced, now) => settleBeforeRevocation(key, { ...priced, permission_ok: false }, now);
const revokedResult = await O.runPlan(O.emptyRunStore(), base({ current_view: cv, ledger: revokedLedger }));
check("permission loss after results are ready releases the hold and withholds the report", revokedResult.status === "halted" && revokedResult.charge.charged_nano === 0n && revokedResult.narrative == null && revokedResult.verification == null && revokedLedger.committed() === 0n, revokedResult);

console.log("#863 timeout with uncertain completion");
const slowStore = O.emptyRunStore();
const Ls = mkLedger();
const bs = mock({ behaviour: { portfolio: () => new Promise(() => {}) } });
const u1 = await O.runPlan(slowStore, base({ plan: single, binding: bs, ledger: Ls, current_view: cv }));
check("a timeout leaves the run uncertain; the hold is not released and nothing is charged yet", u1.status === "uncertain" && Ls.jobs.get("q1").state === "uncertain" && Ls.statement().exact_nano === 0n, u1);
check("re-dispatch is blocked while the outcome is unknown", Ls.dispatch("q1").code === "outcome_unknown", null);
bs.log.set(`${Ls.jobs.get("q1").job_id}:portfolio`, { output: JSON.stringify(good.portfolio), receipt: { request_id: `${Ls.jobs.get("q1").job_id}:portfolio`, attempt: 1, model: M20, status: "complete", usage: { prompt_tokens: 2000, completion_tokens: 350, source: "provider" }, rate_revision: PRICE_BOOK.revision } });
const callsBefore = bs.calls.length;
const u2 = await O.runPlan(slowStore, base({ plan: single, binding: bs, ledger: Ls, current_view: cv }));
check("on resume the completion is reconciled from the receipt log, not repeated", bs.calls.length === callsBefore && u2.status === "complete" && u2.charge.charged_nano === 5n * 505_000n, { calls: bs.calls.length, u2: u2.charge });

const wire = { ...NEWS_SOURCES.find((source) => source.source_id === "src_wire") };
wire.rights = { ...wire.rights, model_ingestion: { audiences: ["owner"], territories: ["GB"] } };
const mixed = {
  ...news, sources: [...news.sources, wire],
  claims: [...news.claims,
    { id: "wire", source: wire.source_id, first_observed_at: "2026-12-02T00:00:00Z", text: "restricted-wire", allowed_use: true },
    { id: "unknown", source: "unknown", first_observed_at: "2026-12-02T00:00:00Z", text: "unknown-source" },
    { id: "late", source: "src-1", first_observed_at: "2026-12-21T00:00:00Z", text: "later-observation" },
    { id: "late-correction", source: "src-1", first_observed_at: "2026-12-02T00:00:00Z", corrected_at: "2026-12-21T00:00:00Z", text: "later-correction" },
    { id: "undated-correction", source: "src-1", first_observed_at: "2026-12-02T00:00:00Z", corrected_at: "unknown", text: "undated-correction" },
  ],
};
const mixedPlan = planFor({ mode: "single", specialists: ["source"] }, mixed);
const mixedBinding = mock();
await O.runPlan(O.emptyRunStore(), base({
  plan: mixedPlan, reviewedNews: mixed, current_view: cv, binding: mixedBinding,
  inputs: { ...inputs, dated_claims: [{ id: "c1", source: "src-1", text: "caller-substitution", allowed_use: true }] },
}));
check("only reviewed claims known at the cutoff reach the model, even with caller overrides",
  mixedBinding.calls[0]?.body.input.claims.map((c) => c.id).join() === "c1,c2", mixedBinding.calls);
check("licensed reporting without a checked ingestion licence has a prequote exclusion",
  mixedPlan.news.decisions.some((d) => d.source_id === wire.source_id && d.reason === "licence_not_checked"), mixedPlan.news);
const removed = { ...mixed, sources: mixed.sources.map((source) => ({ ...source, removed_at: "2026-12-16T00:00:00Z" })) };
const afterRemoval = mock();
await O.runPlan(O.emptyRunStore(), base({ plan: mixedPlan, reviewedNews: removed, current_view: cv, binding: afterRemoval }));
check("withdrawal after planning prevents the model call", afterRemoval.calls.length === 0, afterRemoval.calls);

const sourceOnly = { mode: "single", specialists: ["source"] };
const originalPlan = planFor(sourceOnly, news);
const corrected = { ...news, claims: news.claims.map((claim) => ({ ...claim, corrected_at: "2026-12-10T00:00:00Z" })) };
const correctedPlan = planFor(sourceOnly, corrected);
const correctedBinding = mock();
await O.runPlan(O.emptyRunStore(), base({ plan: correctedPlan, reviewedNews: corrected, current_view: cv, binding: correctedBinding }));
check("corrections known at the cutoff remain eligible and change the plan's evidence digest",
  correctedBinding.calls[0]?.body.input.claims.length === news.claims.length && correctedPlan.news.digest && correctedPlan.news.digest !== originalPlan.news.digest);
const correctedAfterQuote = mock();
await O.runPlan(O.emptyRunStore(), base({ plan: originalPlan, reviewedNews: corrected, current_view: cv, binding: correctedAfterQuote }));
check("a correction added after planning prevents use of the earlier evidence digest", correctedAfterQuote.calls.length === 0);

console.log("#863 failure simulations keep the deterministic report");
const sims = [
  ["source loss", base({ current_view: cv, reviewedNews: { ...news, claims: [] } }), (r) => r.tasks.find((t) => t.task === "source").reason === "rights_denied"],
  ["denied rights", base({ current_view: cv, reviewedNews: { ...news, sources: [] } }), (r) => r.tasks.find((t) => t.task === "source").reason === "rights_denied"],
  ["unavailable model", base({ current_view: cv, plan: single, binding: mock({ behaviour: { portfolio: () => { throw new Error("model unavailable"); } } }) }), (r) => r.tasks[0].reason === "rejected" && r.charge.charged_nano === 0n],
  ["cancellation", base({ current_view: cv, signal: AbortSignal.abort() }), (r) => r.reason === "canceled" && r.charge.charged_nano === 0n],
  ["empty result", base({ current_view: cv, plan: single, binding: mock({ outputs: { ...good, portfolio: { claims: [], summary: "" } } }) }), (r) => r.tasks[0].reason === "empty_result" && r.charge.charged_nano === 0n],
  ["exhausted budget", base({ current_view: cv, scope: scope({ max_nano: 70_000_000n }) }), (r) => r.status === "not_reserved" && r.calls === 0],
];
for (const [name, c, ok] of sims) {
  const r = await O.runPlan(O.emptyRunStore(), c);
  const L = c.ledger;
  const j = L.jobs.get("q1");
  const holdsClosed = !j || ["settled", "released", "uncertain"].includes(j.state);
  check(`${name}: deterministic report kept, holds released or reconciled`, ok(r) && r.deterministic && holdsClosed && L.reconcile().ok, { tasks: r.tasks, status: r.status, reason: r.reason, job: j?.state });
}

console.log("#864 claims against the risk ledger");
const V = (claims, task = "portfolio") => C.verifyClaims([{ task, claims }], facts);
const bad = {
  "pools two loans": { id: "x1", kind: "health_factor", account_scope: ["acct-A", "acct-B"], value: "1.16", book_id: "book_north", sources: [] },
  "internal transfer as profit": { id: "x2", kind: "net_pnl", value: "217.4", book_id: "book_north", sources: [] },
  "one copied source as consensus": { id: "x3", kind: "source_consensus", book_id: "book_north", sources: ["src-1", "src-2"] },
  "proposed governance change as effective": { id: "x4", kind: "governance", proposal: "prop-9", state: "effective", book_id: "book_north", sources: [] },
  "changed sign": { id: "x5", kind: "net_pnl", value: "-17.4", book_id: "book_north", sources: [] },
  "invented price": { id: "x6", kind: "price", asset: "UNI", value: "9", book_id: "book_north", sources: [] },
  "omitted liability": { id: "x7", kind: "net_exposure", value: "12500", includes_liabilities: false, book_id: "book_north", sources: [] },
  "stale citation": { id: "x8", kind: "source_consensus", book_id: "book_north", sources: ["src-old", "src-3"] },
  "reference outside the book": { id: "x9", kind: "health_factor", account_scope: "acct-A", value: "1.25", book_id: "book_south", sources: [] },
  "source without allowed use": { id: "x10", kind: "source_consensus", book_id: "book_north", sources: ["src-nolicence", "src-3"] },
};
for (const [name, claim] of Object.entries(bad)) {
  const v = V([claim]);
  check(`${name}: blocked (${v.results[0].class}, ${v.results[0].rule})`, v.blocked && ["withheld", "outdated"].includes(v.results[0].class), v.results[0]);
}
check("supported claims pass", !V(good.portfolio.claims).blocked && V(good.portfolio.claims).results[0].class === "supported", null);
const dis = C.verifyClaims([{ task: "portfolio", claims: [{ id: "a", kind: "health_factor", account_scope: "acct-B", value: "0.8", book_id: "book_north", sources: [] }] },
  { task: "trade_flow", claims: [{ id: "b", kind: "health_factor", account_scope: "acct-B", value: "0.95", book_id: "book_north", sources: [] }] }], facts);
check("a disagreement stays visible with both positions, rules and sources; nothing is averaged", dis.disagreements.length === 1 && dis.disagreements[0].positions.length === 2 && dis.disagreements[0].resolution.includes("not averaged") && !JSON.stringify(dis).includes("0.875"), dis.disagreements);
check("the contested position is labelled contested, the matching one supported", dis.results.find((x) => x.claim_id === "b").class === "contested" && dis.results.find((x) => x.claim_id === "a").class === "supported", dis.results);
const vPool = V([bad["pools two loans"], good.portfolio.claims[0]]);
check("the editor cannot restate a withheld pooled number", C.checkEditor("Overall health is 1.16.", vPool).reason === "editor_overrides_critical_flag", null);
check("the editor cannot invent a number", C.checkEditor("Exposure is 9999.", vPool).accepted === false, null);
const okEd = C.checkEditor("Account B is at 0.8.", V(good.portfolio.claims));
check("an editor text with only supported numbers is accepted with a digest, statements appended", okEd.accepted && /^sha256:/.test(okEd.text_digest) && /Coverage/.test(okEd.text), okEd);
const fb = C.fallback("Deterministic explanation.", vPool, { run_id: "run_x" });
check("validation failure serves the deterministic explanation, a nonbillable disposition and a reproducible review path", fb.served === "deterministic" && fb.disposition.billable === false && fb.review.reproducible.some((r) => r.rule === "pooled_loans"), fb);
check("private reasoning is dropped before storage", !("reasoning" in C.stripReasoning({ claims: [], reasoning: "secret chain" })), null);
const blockedRun = await O.runPlan(O.emptyRunStore(), base({ plan: single, current_view: cv, binding: mock({ outputs: { ...good, portfolio: { claims: [bad["pools two loans"]], summary: "" } } }) }));
check("in a run, a critical flag rejects that output, falls back and charges nothing", blockedRun.status === "fallback" && blockedRun.fallback.disposition.billable === false && blockedRun.charge.charged_nano === 0n, blockedRun.status);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
