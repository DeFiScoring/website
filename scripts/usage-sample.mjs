#!/usr/bin/env node
// scripts/usage-sample.mjs — the frozen sample behind /dashboard/usage/ (#856, #860, #861).
// ----------------------------------------------------------------------------
// Runs the real usage contracts (plan-rights, usage-statement, price-acceptance,
// usage-ledger, recurring-review) on synthetic inputs and writes their output to
// assets/js/pro/usage-sample.js. The browser never imports worker code; it
// renders this output. test/pro-usage.mjs fails when the committed file
// differs from what this script produces, so the screen cannot drift from the
// contracts.
//
//   node scripts/usage-sample.mjs          write the sample
//   node scripts/usage-sample.mjs --check  exit 1 if the committed sample is stale
//
// Synthetic only: no network, no binding, no price that is a tariff.
// ----------------------------------------------------------------------------

import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as P from "../worker/lib/usage-pricebook.js";
import * as S from "../worker/lib/usage-statement.js";
import * as A from "../worker/lib/price-acceptance.js";
import * as R from "../worker/lib/recurring-review.js";
import * as PR from "../worker/lib/plan-rights.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";

const OUT = new URL("../assets/js/pro/usage-sample.js", import.meta.url);
const M20 = "@cf/openai/gpt-oss-20b", M120 = "@cf/openai/gpt-oss-120b", REV = P.PRICE_BOOK.revision;
const CLOCK = Date.parse("2026-12-15T12:02:00Z"); // the simulated clock of the #713 boards

const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x instanceof Map ? Object.fromEntries(x) : x)));
const sampleLedger = (init) => new PayerLedger(init, { readHostedAuthority: ({ member_id, book_id }) =>
  member_id === "m_owner" && book_id === "book_north" ? {
    account_kind: "pro", policy_version: init.policy_version, flag: true, hosted_opt_in: true, version: 1,
  } : null });
const reserveSample = (ledger, key, scope, now) => {
  const auth = ledger.hostedEntitlement(scope);
  if (!auth.ok) throw new Error(`Synthetic entitlement refused: ${auth.code}`);
  return ledger.reserve({ key, scope: { ...scope, entitlement_ref: auth.entitlement_ref }, now });
};

export function build() {
  // ── #856 plan rights for a Pro account with no AI balance ────────────────
  const actions = [
    ["report_save", "Save a report"], ["report_export_pdf", "Export a report as PDF"], ["report_export_csv", "Export a report as CSV"],
    ["report_export_json", "Export a report as JSON"], ["deterministic_scenario", "Run a stress scenario"], ["alert_evaluation", "Evaluate alerts"],
    ["cache_hit", "Reopen a cached result"], ["mcp_read", "Read from an external assistant (MCP)"], ["local_file_export", "Local file export"],
    ["anonymous_export", "Anonymous public export"], ["legacy_explanation", "Daily AI explanation"],
    ["hosted_specialist_run", "Hosted AI review"],
  ];
  const right = (kind, [action, label], flag) => {
    const d = PR.decide(kind, action, { flag, flags: { pro_reports: flag }, ai_balance_nano: 0n, hosted_opt_in: true, reservation_ok: false, legacy_used_today: 0 });
    return { action, label, allowed: d.allowed, consumes: d.consumes, reason: d.reason, host_fees: d.host_fees ?? null };
  };
  const reports = actions.filter(([action]) => action.startsWith("report_"));
  const accounts = Object.fromEntries(PR.ACCOUNT_KINDS.map((kind) => [kind, {
    invoice: PR.invoiceBoundary(kind, { flag: true }), limits: PR.capacityLimits(kind),
    rights: actions.map((action) => right(kind, action, true)),
    legacy_reports: reports.map((action) => right(kind, action, false)),
  }]));
  const capacity = {
    linked: Array.from({ length: 10 }, (_, i) => `Wallet ${String(i + 1).padStart(2, "0")}`),
    watched: Array.from({ length: 60 }, (_, i) => `Watch ${String(i + 1).padStart(2, "0")}`),
    scheduled: [
      { label: "Wallet 01 review", wallet: "Wallet 01", scope: "linked", state: "active" },
      { label: "Wallet 08 review", wallet: "Wallet 08", scope: "linked", state: "active" },
      { label: "Watch 56 review", wallet: "Watch 56", scope: "watched", state: "active" },
    ],
  };

  // ── #860 quote → explicit acceptance → hold → settle → receipt ───────────
  const tasks = [
    { task: "portfolio", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
    { task: "trade_flow", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
    { task: "source", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 },
    { task: "editor", model: M120, est_in: 3000, est_out: 450, max_in: 4200, max_out: 1160 },
  ];
  const qctx = { payer_id: "pay_north", book_id: "book_north", tariff_multiplier: 5, remaining_allowance_nano: 40_000_000n, now: CLOCK };
  const quote = S.buildQuote(tasks, qctx).quote;
  const digest = A.quoteDigest(quote);
  const tight = S.buildQuote(tasks, { ...qctx, remaining_allowance_nano: 12_000_000n }).quote;
  const none = S.buildQuote(tasks, { ...qctx, remaining_allowance_nano: 0n }).quote;
  const acc = A.acceptQuote(quote, { member_id: "m_owner", tariff_revision: "t5", now: CLOCK, confirmed: true, shown_digest: digest });
  const refusals = {
    unconfirmed: A.acceptQuote(quote, { member_id: "m_owner", tariff_revision: "t5", now: CLOCK, confirmed: false, shown_digest: digest }).code,
    changed: A.acceptQuote({ ...quote, maximum: { ...quote.maximum, nano: "22950001" } }, { member_id: "m_owner", tariff_revision: "t5", now: CLOCK, confirmed: true, shown_digest: digest }).code,
    expired: A.acceptQuote(quote, { member_id: "m_owner", tariff_revision: "t5", now: Date.parse(quote.expires_at), confirmed: true, shown_digest: digest }).code,
  };

  const ledgerOptions = { payer_id: "pay_north", period: "2026-12", policy_version: "pol-3", tariff_multiplier: 5n,
    caps: { payer: 100_000_000n, members: { m_owner: 60_000_000n }, books: { book_north: 100_000_000n } } };
  const L = sampleLedger(ledgerOptions);
  L.setCeiling("member:m_owner", 50_000_000n);
  const scope = { member_id: "m_owner", book_id: "book_north", tariff_revision: "t5", rate_revision: REV, policy_version: "pol-3", membership_version: 4,
    current_membership_version: 4, quote_expires_at: Date.parse(quote.expires_at), period: "2026-12", max_nano: BigInt(quote.maximum.nano), plan_hash: "plan-north", acceptance: acc.acceptance };
  const held = reserveSample(L, "run-001", scope, CLOCK);
  L.allocate("run-001", [{ task: "all", max_nano: BigInt(quote.maximum.nano) }]); L.dispatch("run-001");
  const rc = (id, task, model, i, o, extra = {}) => ({ request_id: id, attempt: 1, model, api_variant: "binding:ai.run/messages", finish_reason: "stop", status: "complete", usage: { prompt_tokens: i, completion_tokens: o, source: "provider" }, rate_revision: REV, task, ...extra });
  const receipts = [rc("r1", "portfolio", M20, 2000, 350), rc("r2", "trade_flow", M20, 2000, 350, { status: "retried" }), rc("r2", "trade_flow", M20, 2000, 350, { attempt: 2 }), rc("r3", "source", M20, 2000, 350), rc("r4", "editor", M120, 3000, 450)];
  const settleReceipt = (ledger, key, q, responses, now) => {
    const priced = P.priceRun(responses, P.PRICE_BOOK, { qualified_override: true });
    priced.lines.forEach((line, i) => { line.usage = responses[i].usage; });
    const settle = ledger.settle(key, { nano: priced.nano, accepted_digest: `sha256:sample-${key}`, rate_revision: REV, callback_id: key, attempts: responses }, now);
    if (!settle.ok) throw new Error(`Sample run did not settle: ${settle.code}`);
    return S.buildReceipt(q, { lines: priced.lines, taskOf: (id) => responses.find((r) => r.request_id === id).task, settle, price_version: REV });
  };
  const receipt = settleReceipt(L, "run-001", quote, receipts, CLOCK + 60_000);
  const replay = L.reserve({ key: "run-001", scope, now: CLOCK + 61_000 });

  const simulateQuote = (key, q, now) => {
    const ledger = sampleLedger(ledgerOptions);
    const accepted = A.acceptQuote(q, { member_id: scope.member_id, tariff_revision: scope.tariff_revision, now, confirmed: true, shown_digest: A.quoteDigest(q) });
    const max = BigInt(q.maximum.nano);
    const reservation = reserveSample(ledger, key, { ...scope, acceptance: accepted.acceptance, max_nano: max, quote_expires_at: Date.parse(q.expires_at) }, now);
    if (!reservation.ok || !ledger.allocate(key, [{ task: "all", max_nano: max }]).ok || !ledger.dispatch(key).ok) throw new Error(`Sample run could not dispatch: ${key}`);
    const responses = receipts.filter((r) => q.lines.some((line) => line.task === r.task));
    return { quote: q, receipt: settleReceipt(ledger, key, q, responses, now + 60_000), job_id: reservation.job.job_id };
  };
  const smaller = simulateQuote("run-smaller", tight.smaller_quote, CLOCK);
  const freshTime = Date.parse(quote.expires_at);
  const renewed = simulateQuote("run-renewed", S.buildQuote(tasks, { ...qctx, now: freshTime }).quote, freshTime);

  // A second accepted run that was cancelled before dispatch, and a third whose outcome is pending reconciliation.
  const small = (key, n) => ({ ...scope, max_nano: n, acceptance: { ...acc.acceptance, ref: `quote-${key}`, max_nano: String(n) } });
  reserveSample(L, "run-002", small("run-002", 4_000_000n), CLOCK + 120_000); L.cancel("run-002", CLOCK + 150_000);
  reserveSample(L, "run-003", small("run-003", 6_000_000n), CLOCK + 180_000); L.allocate("run-003", [{ task: "all", max_nano: 6_000_000n }]); L.dispatch("run-003"); L.markUncertain("run-003");
  L.refund("run-001", "rf-001", 1_000_000n, CLOCK + 240_000);
  const history = [...L.jobs.values()].map((job) => ({ id: job.job_id, at: new Date(job.reserved_at).toISOString(), state: job.state,
    maximum: job.max_nano, captured: job.captured_nano, refunded: job.refunded_nano, reason: job.no_charge_reason ?? null }));

  // ── #860 statement (payer view and a viewer who is not the payer) ────────
  const owner = { payer_id: "pay_north", role: "payer_owner" };
  const statement = S.buildStatement(L, { viewer: owner, subscription: { plan: "Pro", state: "active" }, api_quota: { used: 412, limit: 1000 },
    credits_nano: 0n, invoices: [{ id: "INV-SIM-2026-12" }], disputes: [{ job_id: held.job.job_id, reference: "DSP-SAMPLE-01", state: "open" }] });
  const viewerStatement = S.buildStatement(L, { viewer: { payer_id: "pay_north", role: "report_viewer" }, subscription: { plan: "Pro", state: "active" }, api_quota: { used: 0, limit: 0 } });
  const csv = S.statementCsv(statement);

  // ── #860 personal ceiling ────────────────────────────────────────────────
  const ceiling = { id: "member:m_owner", nano: L.caps.ceilings["member:m_owner"], used: L.ceilingUsed("member:m_owner") };
  const probe = reserveSample(L, "probe", small("probe", 31_000_000n), CLOCK + 300_000);

  // ── #861 recurring review with its own monthly AI ceiling ────────────────
  const consent = { consent_id: "rc-north-weekly", version: 3, book_id: "book_north", payer_id: "pay_north", models: [M20, M120], max_per_run_nano: "22950000",
    period_ceiling_nano: "50000000", weekday: "mon", local_time: "08:00", timezone: "Europe/Zurich", end_date: "2027-03-31", data_categories: ["positions", "flows"],
    rate_revision: REV, book_version: "bv-4" };
  const racc = A.acceptRecurring(consent, { member_id: "m_owner", tariff_revision: "t5", now: Date.parse("2026-12-01T09:00:00Z"), confirmed: true });
  const RL = sampleLedger({ payer_id: "pay_north", period: "2026-12", policy_version: "pol-3", tariff_multiplier: 5n,
    caps: { payer: 200_000_000n, members: { m_owner: 200_000_000n }, books: { book_north: 200_000_000n } } });
  RL.setCeiling(A.ceilingIdFor(consent), BigInt(consent.period_ceiling_nano));
  const st = R.emptyScheduleState();
  const env = (now) => ({ grants_ok: true, plan_ok: true, book_version: "bv-4", billing_evidence_ok: true, data_ok: true, budget_ok: true, now,
    accepted_at: racc.acceptance.accepted_at, rate_revision: REV,
    reserve: (key, max) => reserveSample(RL, key, { ...scope, max_nano: max, acceptance: racc.acceptance, ceiling_id: A.ceilingIdFor(consent), quote_expires_at: racc.acceptance.expires_at }, now) });
  const weeks = ["2026-12-07", "2026-12-14", "2026-12-21"].map((d) => Date.parse(d + "T07:30:00Z"));
  const ticks = weeks.map((t) => {
    const o = R.tick(st, consent, env(t));
    const draft = st.drafts.find((d) => d.id === o.draft);
    return { at: new Date(t).toISOString(), action: o.action, reason: o.reason ?? null, period: o.key ? o.key.split(":").pop() : null,
      draft: draft ? { issued: draft.issued, sent: draft.sent } : null, alerts: o.alerts ?? "continued", skipped: o.skipped ?? [] };
  });
  const reviewNow = Date.parse("2026-12-22T00:00:00Z");
  const heldThisMonth = RL.ceilingUsed(A.ceilingIdFor(consent));
  const maxFits = heldThisMonth + BigInt(consent.max_per_run_nano) <= BigInt(consent.period_ceiling_nano);
  const next = R.nextEligible(st, consent, reviewNow);
  const affordable = R.nextEligible(st, consent, reviewNow, { eligible: (o) => maxFits || !o.local.startsWith("2026-12") });
  const paused = R.emptyScheduleState();
  const pz = R.tick(paused, consent, { ...env(weeks[0]), plan_ok: false });
  const resumeNoReconfirm = R.resume(paused);
  const pricePaused = R.tick(R.emptyScheduleState(), consent, { ...env(weeks[0]), rate_revision: "synthetic-2027-01-01" });
  const permissionPaused = R.tick(R.emptyScheduleState(), consent, { ...env(weeks[0]), grants_ok: false });
  const evidencePaused = R.tick(R.emptyScheduleState(), consent, { ...env(weeks[0]), billing_evidence_ok: false });
  const proposed = { ...consent, version: consent.version + 1, rate_revision: "synthetic-2027-01-01", max_per_run_nano: "25000000", period_ceiling_nano: "55000000" };
  const recurring = {
    consent: { id: consent.consent_id, version: consent.version, weekday: "Monday", local_time: consent.local_time, timezone: consent.timezone, end_date: consent.end_date,
      book: "Book North", payer: "Book North owner", models: consent.models, max_per_run: P.usd(BigInt(consent.max_per_run_nano)),
      monthly_ceiling: P.usd(BigInt(consent.period_ceiling_nano)), data_categories: consent.data_categories, rate_revision: REV,
      maximum_occurrences: R.occurrences(consent, Date.parse("2026-12-01T00:00:00Z"), Date.parse("2027-01-01T00:00:00Z")).length,
      full_price_reviews: Number(BigInt(consent.period_ceiling_nano) / BigInt(consent.max_per_run_nano)) },
    acceptance_ok: racc.ok,
    ceiling_used: P.usd(heldThisMonth),
    ticks, notices: plain(st.notices),
    next: next.next ? { local: next.next.local, utc: new Date(next.next.utc).toISOString() } : null,
    next_affordable: affordable.next ? { local: affordable.next.local, utc: new Date(affordable.next.utc).toISOString() } : null,
    paused_example: { action: pz.action, reason: pz.reason, resume_without_reconfirmation: resumeNoReconfirm.code ?? "ok" },
    permission_paused: permissionPaused.reason,
    evidence_paused: evidencePaused.reason,
    price_paused: pricePaused.reason,
    proposed: { version: proposed.version, rate_revision: proposed.rate_revision, max_per_run: P.usd(BigInt(proposed.max_per_run_nano)),
      monthly_ceiling: P.usd(BigInt(proposed.period_ceiling_nano)) },
  };

  return plain({
    simulated: true,
    label: "Sample usage for Book North — simulated data, synthetic rates, nothing is billed",
    clock: new Date(CLOCK).toISOString(),
    price_book: { revision: REV, effective_from: P.PRICE_BOOK.effective_from, digest: P.bookDigest(P.PRICE_BOOK), note: "Synthetic list rates for arithmetic only. Not a published price." },
    accounts, capacity,
    quote, quote_digest: digest, tight, none, acceptance: acc.acceptance, acceptance_refusals: refusals, hold: { ok: held.ok, job_id: held.job?.job_id },
    receipt, smaller, renewed, history, duplicate_request: { replay: replay.replay, job_id: replay.job?.job_id },
    statement, viewer_statement: viewerStatement, statement_csv: csv,
    ceiling: { ...ceiling, payer_limit: L.caps.payer, book_limit: L.caps.books[scope.book_id], probe: { max_usd: P.usd(31_000_000n), result: probe.code ?? "ok" } },
    recurring,
    collection: S.collect().code,
  });
}

export function render() {
  const data = build();
  return `// assets/js/pro/usage-sample.js — GENERATED by scripts/usage-sample.mjs. Do not edit.\n` +
    `// Output of the usage contracts (#856, #860, #861) on synthetic inputs. Simulated data; nothing is billed.\n` +
    `export const USAGE_SAMPLE = Object.freeze(${JSON.stringify(data, null, 1)});\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const text = render();
  if (process.argv.includes("--check")) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
    if (cur !== text) { console.error("usage-sample.js is stale: run node scripts/usage-sample.mjs"); process.exit(1); }
    console.log("usage-sample.js is current");
  } else {
    fs.writeFileSync(fileURLToPath(OUT), text);
    console.log("wrote assets/js/pro/usage-sample.js");
  }
}
