// The whole Pro path in one run (#743, #871, #1019, #1020, #1021): two wallets, a frozen report, an AI plan and
// quote, a hold in the payer ledger, a mock model, settlement, a removable note, three exports and the statement.
// The ledger is the real Durable Object in local workerd. Accounts, prices, budgets and model answers are
// synthetic, none is a decision, and no payment provider, network or AI binding exists.   node test/pro-e2e.mjs
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { D1, KV } from "./d1.mjs";
import { reportFixture } from "./fixtures/pro-acceptance/report.mjs";
import * as M from "../worker/lib/portfolio-membership.js";
import { compilePlan } from "../worker/lib/agent-plan.js";
import { quoteAnalysisPlan } from "../worker/lib/agent-quote.js";
import { acceptQuote, quoteDigest } from "../worker/lib/price-acceptance.js";
import { emptyRunStore, runPlan } from "../worker/lib/agent-orchestrator.js";
import { payerLedgerClient } from "../worker/lib/payer-ledger-client.js";
import { reportFacts, commentaryFromRun, commentaryProvider } from "../worker/lib/pro/commentary.js";
import { handleReportsV2 } from "../worker/handlers/reports-v2.js";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { createLibrary, memoryStorage } from "../assets/js/pro/library.js";
import { defaultLayout, previewModel, computedFacts } from "../assets/js/pro/composer.js";
import { toJSON, toCSV, parseCSV, toPrintHTML, verifyExport } from "../assets/js/pro/export.js";
import { can } from "../assets/js/pro/capabilities.js";
import * as B from "../worker/lib/pro/books.js";

const big = (_, v) => (typeof v === "bigint" ? String(v) : v);
let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS " : "FAIL "} ${n}${ok ? "" : "  →  " + (JSON.stringify(d, big) ?? "").slice(0, 700)}`); };
const section = (t) => console.log(`\n── ${t}`);

// ── the frozen report ───────────────────────────────────────────────────────
const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/pro-acceptance/two-wallet.json", import.meta.url), "utf8"));
const F = reportFixture(FX);
const REV = buildRevision(F.input).revision;
const layout = defaultLayout(REV.sections);
const NOW = F.CUT + 3600e3;
const PERIOD = new Date(NOW).toISOString().slice(0, 7);
const MODEL = "@cf/openai/gpt-oss-20b";
const [cold, main] = ["Cold storage", "Main wallet"].map((label) => REV.account_subtotals.find((a) => a.account_label === label).account_id);
const facts = reportFacts(REV, { book_id: F.view.book_id });

// ── the payer ledger, in local workerd ──────────────────────────────────────
const dir = fs.mkdtempSync(path.join(tmpdir(), "pro-e2e-"));
const out = path.join(dir, "worker.js");
await build({ entryPoints: [new URL("./fixtures/usage-do/entry.js", import.meta.url).pathname], bundle: true, format: "esm", outfile: out, platform: "neutral", logLevel: "silent" });
const authority = (o = {}) => ({ period: PERIOD, policy_version: "pol-1", tariff_revision: "t1", caps: { payer: 100e6, members: { m1: 100e6 }, books: { [F.view.book_id]: 100e6 } },
  memberships: { [F.view.book_id]: { version: F.view.membership_version, members: ["m1"] } }, ...o });
const start = (authorities) => new Miniflare({ ...convertV4MiniflareOptions({ modules: true, modulesRoot: dir, scriptPath: out, compatibilityDate: "2026-01-01",
  durableObjects: { PAYER_LEDGER: { className: "PayerLedgerDO", useSQLite: true }, RACY: { className: "RacyLedgerDO" } },
  bindings: { PAYER_LEDGER_AUTHORITIES: authorities } }), cf: false, resourcePersistencePath: path.join(dir, "state") });
const names = ["main", "race", "failed", "revoked", "changed", "withdrawn", "restored", "other"].map((n) => `payer-${n}`);
const config = Object.fromEntries(names.map((n) => [n, authority()]));
config["payer-race"] = authority({ caps: { payer: 7e6, members: { m1: 100e6 }, books: { [F.view.book_id]: 100e6 } } });
let mf = start(config);
const raw = async (payer, op, args) => (await mf.dispatchFetch(`http://ledger.invalid/?payer=${payer}`, { method: "POST", body: JSON.stringify({ op, args }) })).json();
const authorize = (payer, o = {}) => raw(payer, "set_hosted_authority", { member_id: "m1", book_id: F.view.book_id, account_kind: "pro", policy_version: "pol-1", flag: true, hosted_opt_in: true, plan_ends_at: null, version: 1, ...o });
const client = async (payer) => payerLedgerClient(await mf.getDurableObjectNamespace("PAYER_LEDGER"), payer);
for (const n of names) if (n !== "payer-other") await authorize(n);

// ── one AI review ───────────────────────────────────────────────────────────
const CONSENT = 1;
const planFor = (view = F.view, scenario = null) => compilePlan({ view, book_id: view.book_id, mode: "panel", specialists: ["portfolio"], editor: true, model: MODEL, consent_version: CONSENT, scenario }).plan;
const current = (view = F.view) => ({ ...view, consent_version: CONSENT });
function order(payer_id, plan, view = F.view) {
  const q = quoteAnalysisPlan(plan, { payer_id, current_view: current(view), remaining_allowance_nano: 100_000_000n, now: NOW });
  const a = acceptQuote(q.quote, { member_id: "m1", tariff_revision: "t1", now: NOW, confirmed: true, shown_digest: quoteDigest(q.quote) });
  return { plan, quote: q.quote, scope: { member_id: "m1", book_id: plan.book_id, tariff_revision: "t1", rate_revision: plan.rate_revision, policy_version: "pol-1",
    membership_version: plan.membership_version, quote_expires_at: Date.parse(q.quote.expires_at), period: PERIOD, max_nano: BigInt(q.quote.maximum.nano), plan_hash: plan.plan_hash, acceptance: a.acceptance } };
}
const claim = (id, account, value) => ({ id, kind: "health_factor", account_scope: account, value, direction: "higher_is_safer", book_id: F.view.book_id, sources: [] });
const NOTE = "The first loan has a health factor of 0.8 and is past its threshold. The other is at 1.25.";
function model({ claims = [claim("c1", cold, "0.8"), claim("c2", main, "1.25")], summary = NOTE, before = {}, metered = true } = {}) {
  const b = { calls: [], async run(name, input) {
    const editor = !!JSON.parse(input.messages.find((m) => m.role === "user").content).approved;
    const task = editor ? "editor" : "portfolio";
    b.calls.push({ task, sent: JSON.stringify(input) });
    if (before[task]) await before[task]();
    const answer = editor ? { claims: [], summary } : { claims, summary: "" };
    return { choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }], usage: !metered ? undefined : editor ? { prompt_tokens: 900, completion_tokens: 100 } : { prompt_tokens: 2000, completion_tokens: 300 } };
  } };
  return b;
}
const review = async (payer, key, ord, { binding = model(), store = emptyRunStore(), view = F.view, ...o } = {}) => ({ binding, store, run: await runPlan(store, {
  plan: ord.plan, quote_key: key, scope: ord.scope, ledger: await client(payer), binding, ledgerFacts: facts,
  inputs: { pin: ord.plan.tasks[0].pin, portfolio_measures: { loans: facts.loans, net_exposure: facts.exposure.net } },
  current_view: current(view), epoch: 1, currentEpoch: () => 1, deterministic: "The report's own figures.", now: NOW, timeout_ms: 1000, qualified_override: true, ...o }) });
const books = async (payer) => (await raw(payer, "state", { period: PERIOD }));
const n = (v) => BigInt(v?.$n ?? v ?? 0);

try {
  // ───────────────────────────────────────────────────────────────────────────
  section("1. Two wallets, one frozen report, no AI");
  const store = memoryStorage();
  const library = (accountId) => createLibrary({ storage: store, accountId, now: () => new Date(NOW).toISOString() });
  const saved = library("acct_e2e").save({ name: "December review", revision: REV, revision_digest: REV.digest, layout, status: "previewed" });
  const reopened = library("acct_e2e").get(saved.draft.id);
  check("the saved report reopens on this device with the same digest, for its owner only", verifyRevision(reopened.revision).ok && reopened.revision.digest === REV.digest && library("acct_other").get(saved.draft.id) === null, saved);
  const plain = previewModel(REV, layout, { audience: "owner" });
  const sum = (field) => REV.account_subtotals.reduce((t, a) => t + Number(a[field]), 0);
  check("the two wallets' subtotals add up to the book, exactly", REV.account_subtotals.length === 2 && String(sum("holdings_value_assessed")) === REV.consolidated_exposure.holdings
    && String(sum("debt_value_assessed")) === REV.consolidated_exposure.debt, REV.account_subtotals);
  check("one loan is past its threshold and no combined health factor exists", facts.loans[cold].hf === "0.8" && facts.loans[main].hf === "1.25" && !JSON.stringify(REV).includes('"1.16"'), facts.loans);
  const entitled = (plan, flag) => can({ account: { id: "u", plan, plan_status: "active" }, flags: { pro_reports: flag }, book: { id: "b", owner_id: "u", kind: "personal", purpose: "personal_review" } }, "export_pdf").ok;
  check("export needs a paid plan and the report switch", entitled("pro", true) && !entitled("free", true) && !entitled("pro", false), null);

  // ───────────────────────────────────────────────────────────────────────────
  section("2. Plan, quote, acceptance, hold, model, settlement");
  const plan = planFor();
  const ord = order("payer-main", plan);
  const before = await books("payer-main");
  check("a plan and a quote hold no money", ord.quote.plan_hash === plan.plan_hash && n(before.committed) === 0n && before.jobs === 0, before);
  const first = await review("payer-main", "review-1", ord);
  const { run } = first;
  check("the run makes the two planned calls and is accepted", run.status === "complete" && run.calls === 2 && !run.charge.reason, run);
  const list = 2000n * 200n + 300n * 300n + 900n * 200n + 100n * 300n;
  check("the charge is the metered use at the quoted price, below the accepted maximum", run.charge.charged_nano === list && list < BigInt(ord.quote.maximum.nano)
    && run.charge.charged_nano + run.charge.released_nano === BigInt(ord.quote.maximum.nano), { list: String(list), charge: run.charge });
  const sent = first.binding.calls.map((c) => c.sent).join("");
  const private_ = [...Object.values(FX.accounts), ...Object.values(F.aliases), ...FX.notes.map((x) => x.text), FX.tenant_id];
  check("the model never receives an address, alias, note or tenant id", private_.every((x) => !sent.toLowerCase().includes(x.toLowerCase())), private_.filter((x) => sent.toLowerCase().includes(x.toLowerCase())));

  // ───────────────────────────────────────────────────────────────────────────
  section("3. The note joins the report and leaves it again");
  const made = commentaryFromRun({ run, plan, revision: REV });
  const note = made.commentary;
  check("the accepted text attaches to this revision with its evidence", made.ok && note.revision_digest === REV.digest && note.evidence_ids.length === 3 && note.evidence_ids.every((id) => REV.evidence.some((e) => e.id === id)), made);
  check("the note carries no price, plan, job or member reference", [run.job_id, plan.plan_hash, String(list), ord.quote.maximum.nano, "payer-main"].every((x) => !JSON.stringify(note).includes(x)), note);
  const withNote = previewModel(REV, layout, { audience: "owner", commentary: note });
  const removed = previewModel(REV, layout, { audience: "owner", commentary: note, include_commentary: false });
  check("the note shows apart from the figures, and removing it changes no figure or digest", withNote.commentary?.text === run.narrative && removed.commentary === null
    && [withNote, removed].every((m) => computedFacts(m) === computedFacts(plain) && m.revision_digest === REV.digest), withNote.commentary_omitted);
  check("another person's copy leaves the note out", previewModel(REV, layout, { audience: "recipient", commentary: note }).commentary === null, null);

  // ───────────────────────────────────────────────────────────────────────────
  section("4. PDF, CSV and JSON from the same frozen figures");
  const files = { json: toJSON(withNote), csv: toCSV(withNote), pdf: toPrintHTML(withNote) };
  const J = JSON.parse(files.json), C = parseCSV(files.csv);
  check("the JSON and CSV files verify against their own content", verifyExport(files.json).ok && verifyExport(files.csv).ok, [verifyExport(files.json), verifyExport(files.csv)]);
  check("all three name the same revision", J.revision_digest === REV.digest && files.csv.includes(REV.digest) && files.pdf.includes(REV.digest), J.revision_digest);
  check("all three carry both wallets' subtotals", REV.account_subtotals.every((a) => J.account_subtotals.some((x) => x.account === a.account_label && x.holdings.value === a.holdings_value_assessed && x.debt.value === a.debt_value_assessed)
    && ["holdings", "debt"].every((k) => files.csv.includes(a[`${k}_value_assessed`]) && files.pdf.replace(/[,\s]/g, "").includes(a[`${k}_value_assessed`]))), J.account_subtotals);
  check("all three carry the note, and none without it", J.commentary.text === note.text && C.some((r) => r.record_type === "commentary") && files.pdf.includes("Explanation")
    && !JSON.parse(toJSON(removed)).commentary && !parseCSV(toCSV(removed)).some((r) => r.record_type === "commentary") && !toPrintHTML(removed).includes("Explanation — not a computed figure"), null);
  const after = await books("payer-main");
  check("previewing and exporting cost nothing", n(after.captured) === list && after.jobs === 1, after);
  const again = await review("payer-main", "review-1", ord, { store: first.store, binding: first.binding });
  check("opening the same review again returns it without a call or a charge", again.run.resumed && first.binding.calls.length === 2 && n((await books("payer-main")).captured) === list, again.run);

  // ───────────────────────────────────────────────────────────────────────────
  section("5. The monthly statement");
  const ask = (viewer) => client("payer-main").then((c) => c.statement({ viewer, subscription: { plan: "pro", state: "active" }, api_quota: { used: 0, limit: 0 } }));
  const st = await ask({ payer_id: "payer-main", role: "payer_owner" });
  check("the statement lists the one charge, exactly, apart from the subscription", st.ok && st.billed_usage.length === 1 && st.billed_usage[0].amount.nano === String(list) && st.total.exact.nano === String(list) && st.held.jobs === 0 && st.subscription.plan === "pro", st);
  check("another payer, or a member without the finance role, sees no figures", (await Promise.all([ask({ payer_id: "payer-other", role: "payer_owner" }), ask({ payer_id: "payer-main", role: "member" })])).every((x) => !x.ok && !JSON.stringify(x, big).includes(String(list))), null);
  check("no payment is collected", /^disabled/.test(st.collection), st.collection);

  // ───────────────────────────────────────────────────────────────────────────
  section("6. Concurrent requests and retries");
  const raceOrd = order("payer-race", plan);
  const fit = 7_000_000n / raceOrd.scope.max_nano;
  const c = await client("payer-race");
  const { entitlement_ref } = await c.hostedEntitlement(raceOrd.scope);
  const race = await Promise.all(Array.from({ length: 20 }, (_, i) => c.reserve({ key: `r${i}`, scope: { ...raceOrd.scope, entitlement_ref }, now: NOW })));
  check("20 holds at once never pass the budget", fit > 0n && BigInt(race.filter((r) => r.ok).length) === fit && race.filter((r) => !r.ok).every((r) => r.code === "over_payer_cap"), { fit: String(fit), codes: race.map((r) => r.code ?? "ok") });
  const twice = await Promise.all(Array.from({ length: 5 }, () => c.reserve({ key: `r${race.findIndex((r) => r.ok)}`, scope: { ...raceOrd.scope, entitlement_ref }, now: NOW })));
  const held = await books("payer-race");
  check("retrying one hold returns that hold", twice.every((r) => r.ok) && new Set(twice.map((r) => r.job.job_id)).size === 1 && n(held.committed) === fit * raceOrd.scope.max_nano, { twice, held });

  // ───────────────────────────────────────────────────────────────────────────
  section("7. Nothing useful, nothing charged");
  const fOrd = order("payer-failed", plan);
  const failing = {
    "the model fails": model({ before: { portfolio: () => { throw new Error("synthetic outage"); } } }),
    "the answer has a figure the report does not hold": model({ claims: [claim("c1", cold, "1.80")] }),
    "the answer pools both wallets into one health factor": model({ claims: [claim("c1", [cold, main], "1.16")] }),
    "the answer names a wallet outside the report": model({ claims: [claim("c1", "acct_unknown", "0.8")] }),
  };
  for (const [name, binding] of Object.entries(failing)) {
    const { run: r } = await review("payer-failed", `f-${name}`, fOrd, { binding });
    check(`${name}: no charge and no note`, r.charge?.charged_nano === 0n && !commentaryFromRun({ run: r, plan, revision: REV }).ok, r);
  }
  const wrongText = await review("payer-failed", "f-editor", fOrd, { binding: model({ summary: "The first loan has a health factor of 2.4." }) });
  check("text with an unsupported number is never attached", commentaryFromRun({ run: wrongText.run, plan, revision: REV }).code === "no_accepted_text", wrongText.run);
  const unmetered = await review("payer-failed", "f-unmetered", fOrd, { binding: model({ metered: false }) });
  check("an answer without token counts is never charged", unmetered.run.charge.charged_nano === 0n, unmetered.run);
  check("a run whose settlement was released is not attached", commentaryFromRun({ run: { ...run, charge: { charged_nano: 0n, released_nano: 1n, reason: "missing counters" } }, plan, revision: REV }).code === "run_not_accepted", null);
  const elsewhere = await review("payer-failed", "f-elsewhere", fOrd, { binding: model({ claims: [claim("c1", cold, "0.9")], summary: "The first loan has a health factor of 0.9." }), ledgerFacts: { ...facts, loans: { [cold]: { hf: "0.9" } } } });
  check("a run accepted against other figures does not attach to this report", elsewhere.run.status === "complete" && commentaryFromRun({ run: elsewhere.run, plan, revision: REV }).code === "claim_not_in_report", elsewhere.run);
  const stF = await books("payer-failed");
  check("every hold is closed afterwards", n(stF.committed) === n(stF.captured) && stF.reconcile.ok, stF);

  // ───────────────────────────────────────────────────────────────────────────
  section("8. Lost permission and changed plan");
  await authorize("payer-revoked", { hosted_opt_in: false, version: 2 });
  const refused = await review("payer-revoked", "rv-1", order("payer-revoked", plan));
  check("an opt-out before the run: no hold, no call", refused.run.status === "not_reserved" && refused.binding.calls.length === 0 && (await books("payer-revoked")).jobs === 0, refused.run);
  await authorize("payer-revoked", { account_kind: "expired", version: 3 });
  check("a lapsed plan: refused the same way", (await review("payer-revoked", "rv-2", order("payer-revoked", plan))).run.reason === "not_entitled", null);
  const changed = await client("payer-changed");
  const chOrd = order("payer-changed", plan);
  const old = await changed.hostedEntitlement(chOrd.scope);
  await authorize("payer-changed", { account_kind: "plus", version: 2 });
  check("a plan changed after the decision needs a fresh decision", (await changed.reserve({ key: "ch", scope: { ...chOrd.scope, entitlement_ref: old.entitlement_ref }, now: NOW })).code === "stale_entitlement", null);
  const edited = planFor(F.view, "collateral −15%");
  check("a quote accepted for one plan cannot pay for another", (await review("payer-changed", "ch2", { ...chOrd, plan: edited })).run.reason === "quote_for_different_plan", null);
  check("a run of one plan cannot be attached as another's", commentaryFromRun({ run, plan: edited, revision: REV }).code === "run_of_another_plan", null);
  const epoch = { v: 1 };
  const stopped = await review("payer-withdrawn", "wd", order("payer-withdrawn", plan), { currentEpoch: () => epoch.v, binding: model({ before: { portfolio: () => { epoch.v = 2; } } }) });
  check("consent withdrawn during a run: no further call, no charge, no note", stopped.binding.calls.length === 1 && stopped.run.charge?.charged_nano === 0n && !commentaryFromRun({ run: stopped.run, plan, revision: REV }).ok, stopped.run);

  // ───────────────────────────────────────────────────────────────────────────
  section("9. Another tenant, a changed book and a superseded report");
  const foreign = await review("payer-other", "x", order("payer-other", plan));
  check("a payer without a decision for this book cannot start", foreign.run.status === "not_reserved" && foreign.binding.calls.length === 0, foreign.run);
  check("a member outside the book is refused by the ledger", (await (await client("payer-main")).hostedEntitlement({ ...ord.scope, member_id: "m9" })).code === "permission_denied", null);
  const joined = M.applyChange(F.book, { ...FX.later_membership, effective_at: F.CUT - 1000, known_at: F.CUT - 1000 }, { tenant_id: FX.tenant_id, expected_version: F.book.version }).book;
  const newer = { ...current(), membership_version: joined.version };
  const halted = await review("payer-main", "review-2", ord, { current_view: newer });
  check("a wallet added later: the old plan stops before any hold", halted.run.reason === "plan_invalid" && halted.binding.calls.length === 0, halted.run);
  const REV2 = buildRevision({ ...F.input, parent_revision: REV.revision_id, positions: F.input.positions.map((p, i) => (i === 0 ? { ...p, value: "31" } : p)) });
  check("a corrected report is a new revision and drops the old note", REV2.ok && REV2.revision.digest !== REV.digest
    && previewModel(REV2.revision, defaultLayout(REV2.revision.sections), { commentary: note }).commentary_omitted === "different_revision", REV2.error);
  const otherView = structuredClone(REV); otherView.positions[0].value = "999";
  check("an edited report accepts no note", !verifyRevision(otherView).ok && commentaryFromRun({ run, plan, revision: otherView }).code === "report_not_current", null);
  const { ok: rebuilt, revision: laterRev } = buildRevision({ ...F.input, sources: { ...F.input.sources, view_hash: "sha256:" + "9".repeat(64) } });
  check("a report from other sealed evidence accepts no note", rebuilt && commentaryFromRun({ run, plan, revision: laterRev }).code === "different_evidence", rebuilt);

  // ───────────────────────────────────────────────────────────────────────────
  section("10. The report route: the owner's note, rechecked every time");
  const db = new D1("./migrations");
  const sql = (q, ...a) => db.db.prepare(q).run(...a);
  for (const [uid, tier] of [["u-owner", "pro"], ["u-other", "pro"], ["u-free", null]]) {
    sql("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)", uid, NOW, NOW);
    if (tier) sql("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?)", uid, tier, NOW + 1e10, NOW, NOW);
  }
  const iso = new Date(NOW).toISOString();
  await B.createBook(db, { book_id: "bk_e2e", org_id: "u-owner", owner_user_id: "u-owner", kind: "client", client_alias: "Synthetic", purpose: "client_review", now: iso });
  const consent = await B.recordConsent(db, { receipt_id: "cr_e2e", user_id: "u-owner", book_id: "bk_e2e", scope: "ai", now: iso });
  const provider = commentaryProvider({ find: async ({ user_id, revision_digest }) => (user_id === "u-owner" && revision_digest === REV.digest ? note : null),
    stillAuthorized: async ({ user_id }) => !!(await B.activeConsent(db, { user_id, scope: "ai", book_id: "bk_e2e" })) });
  const get = async (uid, digest = REV.digest, acceptedReportCommentary = provider) => {
    const res = await handleReportsV2(new Request(`https://defiscoring.com/api/v2/reports/capabilities?revision=${digest}`), { HEALTH_DB: db, DEFI_CACHE: new KV(), PRO_REPORT_FLAGS: '{"pro_reports":true}' },
      { session: async () => ({ user: { id: uid } }), acceptedReportCommentary, now: () => iso });
    return { status: res.status, body: await res.json() };
  };
  const mine = await get("u-owner");
  check("the owner gets the note for this exact revision", consent && mine.status === 200 && mine.body.accepted_commentary?.text === note.text, mine);
  check("another member, a Free member or another revision gets none", (await Promise.all([get("u-other"), get("u-free"), get("u-owner", REV2.revision.digest)])).every((r) => !r.body.accepted_commentary), null);
  await B.revokeConsent(db, { user_id: "u-owner", scope: "ai", book_id: "bk_e2e", now: iso });
  check("after the consent is withdrawn, the note is gone and the report still exports", !(await get("u-owner")).body.accepted_commentary && verifyExport(toJSON(plain)).ok, null);
  check("a failing permission check shows no note", !(await get("u-owner", REV.digest, commentaryProvider({ find: async () => note, stillAuthorized: async () => { throw new Error("down"); } }))).body.accepted_commentary, null);

  // ───────────────────────────────────────────────────────────────────────────
  section("11. Restart and restore");
  const rOrd = order("payer-restored", plan);
  const live = await client("payer-restored");
  const dec = await live.hostedEntitlement(rOrd.scope);
  await live.reserve({ key: "open", scope: { ...rOrd.scope, entitlement_ref: dec.entitlement_ref }, now: NOW });
  await mf.dispose();
  mf = start({ ...config, "payer-restored": authority({ memberships: { [F.view.book_id]: { version: F.view.membership_version + 1, members: ["m1"] } } }) });
  const st2 = await client("payer-main").then((x) => x.statement({ viewer: { payer_id: "payer-main", role: "finance" }, subscription: { plan: "pro", state: "active" }, api_quota: { used: 0, limit: 0 } }));
  check("the statement is identical after a restart", JSON.stringify(st2) === JSON.stringify(st), st2);
  const repeat = await (await client("payer-main")).reserve({ key: "review-1", scope: { ...ord.scope, entitlement_ref: (await (await client("payer-main")).hostedEntitlement(ord.scope)).entitlement_ref }, now: NOW });
  check("the settled review cannot be charged again after a restart", repeat.ok && repeat.job.state === "settled" && n((await books("payer-main")).captured) === list, repeat);
  check("a hold restored into a changed book cannot start work", (await (await client("payer-restored")).dispatch("open", NOW)).code === "stale_membership", null);
} finally {
  await mf.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\npro-e2e: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
