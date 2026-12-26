// Cross-feature integration checks for portfolio intelligence (#715, #843).
// Session DFS-20261218-S36. Record: docs/verification/2026-12-18-s36-integration.md
//
// The feature suites each test one module. This suite tests the seams
// *between* modules that are already on main, in the order a customer
// journey crosses them:
//
//   §1 membership (#844) → sealed view (#847)
//   §2 sealed view → deterministic risk (#850, #851)
//   §3 entitlement: plan rights (#856) ↔ Pro capabilities (#774) ↔ published pricing (#817)
//   §4 sealed view → analysis plan (#862) → quote (#860) → acceptance → reservation (#858) → settlement (#859) → receipt/statement
//   §5 news permission (#853) → analysis plan (#862)
//   §6 connector read boundary (#867): assistant projection = browser projection
//   §7 membership capacity (#844) ↔ plan capacity (#856)
//
// Verdicts per check:
//   PASS  the contract holds across the seam
//   GAP   a reproduced integration defect, named by its issue; the check
//         asserts the defect is still present so a fix flips it (then turn it into a PASS)
//   FAIL  a seam that was expected to hold does not
// Exit 1 on any FAIL. S36_STRICT=1 also exits 1 on any GAP.
//
// Synthetic fixtures only. fetch is replaced by a function that fails the
// suite. No Workers AI binding, no billing, no wallet, no network.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { D1MembershipStore } from "../worker/lib/membership-store-d1.js";
import * as M from "../worker/lib/portfolio-membership.js";
import * as V from "../worker/lib/portfolio-cutoff.js";
import * as L from "../worker/lib/loan-health.js";
import * as MC from "../worker/lib/model-compare.js";
import * as PR from "../worker/lib/plan-rights.js";
import * as CAP from "../assets/js/pro/capabilities.js";
import * as AP from "../worker/lib/agent-plan.js";
import * as P from "../worker/lib/usage-pricebook.js";
import * as S from "../worker/lib/usage-statement.js";
import * as ACC from "../worker/lib/price-acceptance.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import * as NS from "../assets/js/pro/news-sources.js";
import { hashOf } from "../worker/lib/pi-hash.js";
import { quoteAnalysisPlan } from "../worker/lib/agent-quote.js";
import { reportInputFromPortfolio } from "../worker/lib/pro/portfolio-report.js";
import { SOURCES as NEWS_SOURCES } from "../assets/js/pro/news-samples.js";

globalThis.fetch = () => { throw new Error("integration-pi-s36: network is not allowed"); };

const STRICT = process.env.S36_STRICT === "1";
const JSON_OUT = process.argv.includes("--json");
const results = [];
const out = (line) => { if (!JSON_OUT) console.log(line); };
const pass = (id, name, ok, detail) => { results.push({ id, name, verdict: ok ? "PASS" : "FAIL", detail: ok ? undefined : detail }); out(`  ${ok ? "PASS" : "FAIL"} ${id} ${name}${ok ? "" : "  → " + JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? v.toString() : v))}`); };
// gap(): `present` is true while the defect reproduces. If it stops reproducing, the check FAILs so the record is updated.
const gap = (id, issue, name, present, detail) => {
  const verdict = present ? "GAP" : "FAIL";
  results.push({ id, issue, name, verdict, detail: present ? undefined : "defect no longer reproduces: convert this check to PASS and update the record" });
  out(`  ${verdict} ${id} [${issue}] ${name}${present ? "" : "  → defect no longer reproduces; update the S36 record"}`);
};
const section = (t) => out(`\n${t}`);

// ── shared synthetic fixture ────────────────────────────────────────────────
const TENANT = "tenant_s36";
const WA = "0x00000000000000000000000000000000000a11ce";
const WB = "0x00000000000000000000000000000000000000b0";
const T0 = Date.parse("2026-12-15T12:00:00Z");
const DAY = 864e5;
const policy = { revision: "pol-s36", market: ["ast_eth"], token: [], fx: [], supported_chains: ["eip155:1"] };

let book = M.emptyBook("book_s36", TENANT);
const join = (b, c) => M.applyChange(b, c, { tenant_id: TENANT, expected_version: b.version }).book;
book = join(book, { op: "join", chain: 1, address: WA, source: "linked", effective_at: T0 - 2 * DAY, known_at: T0 - 2 * DAY });
const snapV1 = M.snapshotAt(book, T0);
const bookV1 = book;
book = join(book, { op: "join", chain: 1, address: WB, source: "watched", effective_at: T0 - DAY, known_at: T0 - DAY });
const snapV2 = M.snapshotAt(book, T0);
const reads = [
  { kind: "wallet", key: `eip155:1:${WA}`, outcome: "ok", observed_at: T0 - 300e3, chain: "eip155:1", branch: { height: 100, hash: "0xh100" }, rows: [{ asset_id: "ast_eth", quantity: "1.5" }], input_hash: "in_a" },
  { kind: "wallet", key: `eip155:1:${WB}`, outcome: "ok", observed_at: T0 - 240e3, chain: "eip155:1", branch: { height: 100, hash: "0xh100" }, rows: [{ asset_id: "ast_usdc", quantity: "2000" }], input_hash: "in_b" },
  { kind: "market", key: "ast_eth", outcome: "ok", observed_at: T0 - 180e3, chain: "eip155:1", branch: { height: 101, hash: "0xh101", parent_hash: "0xh100" }, rows: [{ price: "3000.00" }], input_hash: "in_m" },
];
const seal = (snapshot, membership_version, extra = {}) => V.sealView({ tenant_id: TENANT, snapshot, membership_version, cutoff: T0, policy, reads, ...extra });
const view = seal(snapV2, book.version);

// ── §1 membership → sealed view ─────────────────────────────────────────────
section("§1 membership (#844) → sealed view (#847)");
pass("1.1", "a current snapshot seals complete with one wallet partition per member", view.status === "complete" && view.partitions.filter((p) => p.kind === "wallet").length === snapV2.members.length, view.missing);
pass("1.2", "the view names the snapshot it was sealed from", view.snapshot_hash === snapV2.snapshot_hash, null);
pass("1.3", "another tenant cannot seal the book's snapshot", V.sealView({ tenant_id: "tenant_other", snapshot: snapV2, membership_version: book.version, cutoff: T0, policy, reads }).code === "not_found", null);
{
  // #1018 (fixed): the snapshot names the membership version it was taken from, inside its hash.
  pass("1.4", "a snapshot records its membership version (v1 before the second join, v2 after)", snapV1.membership_version === bookV1.version && snapV2.membership_version === book.version, [snapV1.membership_version, snapV2.membership_version]);
  const stale = seal(snapV1, book.version);
  pass("1.5", "a v1 snapshot cannot be sealed as membership v2", stale.ok === false && stale.code === "snapshot_version_mismatch", stale);
  pass("1.5a", "…so no analysis plan can be compiled from it", AP.compilePlan({ view: stale, mode: "deterministic", questions: ["liquidation_shock"], consent_version: 1 }).code === "no_sealed_view", null);
  const honest = seal(snapV1, bookV1.version);
  const hp = AP.compilePlan({ view: honest, mode: "deterministic", questions: ["liquidation_shock"], consent_version: 1 }).plan;
  pass("1.5b", "a plan on the honest v1 view is invalid once the membership is v2", AP.planStillValid(hp, { view_hash: honest.view_hash, membership_version: book.version, consent_version: 1 }).ok === false, null);
  const { snapshot_hash, ...body } = snapV1;
  const unversioned = { ...body, membership_version: undefined };
  const uv = seal({ ...unversioned, snapshot_hash: hashOf(unversioned) }, undefined);
  pass("1.5c", "an unversioned snapshot is refused, not trusted", uv.ok === false && uv.code === "snapshot_unversioned", uv);
}
{
  const honest = seal(snapV1, bookV1.version);
  const r1 = reportInputFromPortfolio({ book, snapshot: snapV1, view: honest, holdings: [], loans: null, flows: null });
  pass("1.7", "the Pro report bridge refuses a view of an older membership (no member silently dropped)", r1.ok === false && r1.error === "membership_changed", r1);
  // A forged snapshot: v1's members relabelled as v2 and re-hashed. sealView cannot see the book, so it accepts it;
  // the report bridge recomputes the snapshot from the book and refuses it.
  const { snapshot_hash, ...body } = snapV1;
  const fb = { ...body, membership_version: book.version };
  const forged = Object.freeze({ ...fb, snapshot_hash: hashOf(fb) });
  const fv = seal(forged, book.version);
  const r2 = reportInputFromPortfolio({ book, snapshot: forged, view: fv, holdings: [], loans: null, flows: null });
  pass("1.7a", "a re-hashed snapshot relabelled as v2 is refused by the report bridge (recomputed from the book)", fv.status === "complete" && r2.ok === false && r2.error === "snapshot_not_of_book", { fv: fv.status, r2 });
  const r3 = reportInputFromPortfolio({ book, snapshot: snapV2, view, holdings: [], loans: null, flows: null });
  pass("1.7b", "the current snapshot still builds a report input with both members", r3.ok === true && r3.accounts.length === 2, r3.ok ? r3.accounts.length : r3);
}
pass("1.6", "a membership change gives a different job id for the same cutoff", seal(snapV1, bookV1.version).job_id !== view.job_id, null);

// ── §2 sealed view → deterministic risk ─────────────────────────────────────
section("§2 sealed view → deterministic risk (#850, #851)");
{
  const pos = (claim_id, account_id, side, value_usd) => ({ claim_id, account_id, protocol: "lend-x", scope: "account", side, asset_id: side === "debt" ? "ast_usdc" : "ast_eth", value_usd, threshold: side === "debt" ? undefined : "0.80", issuer: "iss_1", oracle: "orc_1" });
  const accts = snapV2.members.map((m) => m.account_id);
  const positions = [pos("a-c", accts[0], "collateral", "12500"), pos("a-d", accts[0], "debt", "8000"), pos("b-c", accts[1], "collateral", "2000"), pos("b-d", accts[1], "debt", "2000")];
  const loans = L.portfolioLoans(positions);
  pass("2.1", "loan scopes use the membership account ids of the sealed snapshot", loans.scopes.every((s) => accts.includes(s.account_id)), loans.scopes.map((s) => s.account_id));
  pass("2.2", "the breached loan (HF 0.8000) is found although the pooled figure would exceed one", loans.breached.length === 1 && loans.cross_scope_health_factor === "suppressed", loans.breached);
  // The view's wallet rows are quantities; loan-health needs valued positions. No module on main maps one to the other.
  const valued = view.partitions.filter((p) => p.kind === "wallet").flatMap((p) => p.rows || []);
  gap("2.3", "#850 (known)", "no adapter on main turns sealed-view rows into loan-health positions (rows have no side, value or threshold)",
    valued.length > 0 && valued.every((r) => r.side === undefined && r.value_usd === undefined), valued);
  // A run's identity comes from the view; the view has no `price_basis`, so its policy revision stands in for it.
  const runOf = (metric) => ({ metric, snapshot_hash: view.snapshot_hash, membership_version: view.membership_version, cutoff: view.cutoff, price_basis: view.policy_revision, input_hash: view.view_hash });
  const inc = MC.incompatibilities(runOf("leverage"), runOf("exposure"));
  pass("2.4", "two model runs identified from the same sealed view are compatible", inc.length === 0, inc);
  const bare = MC.incompatibilities({ ...runOf("leverage"), price_basis: undefined }, runOf("exposure"));
  pass("2.5", "a run that does not name its price basis is refused, not compared", bare.includes("price_basis missing"), bare);
  pass("2.6", "a run on an older membership version is refused", MC.incompatibilities({ ...runOf("leverage"), membership_version: bookV1.version }, runOf("exposure")).includes("membership_version differs"), null);
}

// ── §3 entitlement ─────────────────────────────────────────────────────────
section("§3 entitlement: plan rights (#856) ↔ capabilities (#774) ↔ published pricing (#817)");
{
  const actions = { report_save: "local_save", report_export_pdf: "export_pdf", report_export_csv: "export_csv", report_export_json: "export_json" };
  const kinds = { free: ["free", "active"], pro: ["pro", "active"], plus: ["plus", "active"], organization: ["enterprise", "active"] };
  const disagree = (flag) => {
    const d = [];
    for (const [k, [plan, st]] of Object.entries(kinds)) for (const [a, ca] of Object.entries(actions)) {
      const pr = PR.decide(k, a, { flags: { pro_reports: flag } });
      const c = CAP.can({ account: { id: "u1", plan, plan_status: st }, flags: { pro_reports: flag }, book: { id: "b", owner_id: "u1", kind: "personal", purpose: "personal_review" } }, ca);
      if (pr.allowed !== c.ok) d.push(`${k}.${a}: plan-rights=${pr.allowed} capabilities=${c.ok}`);
    }
    return d;
  };
  pass("3.1", "with pro_reports on, both deciders agree on every personal report action", disagree(true).length === 0, disagree(true));
  const off = disagree(false);
  pass("3.2", "with pro_reports off, both deciders agree on every personal report action", off.length === 0, off);
  const html = readFileSync(new URL("../pricing/index.html", import.meta.url), "utf8");
  const cfg = readFileSync(new URL("../_config.yml", import.meta.url), "utf8");
  const publishedOff = /^pro_reports:\s*false/m.test(cfg);
  const legacyRow = /<th>PDF report export<\/th><td[^>]*>—<\/td><td data-tier-label="Pro">—<\/td>/.test(html);
  const capPro = CAP.can({ account: { id: "u1", plan: "pro", plan_status: "active" } }, "export_pdf").ok;
  pass("3.3", "the published pricing table (pro_reports: false) and the server capability answer both leave PDF export out of Pro",
    publishedOff && legacyRow && capPro === false, { publishedOff, legacyRow, capPro });
  pass("3.4", "both deciders recognize an enterprise subscription and plan rights still accept organization",
    CAP.planStateOf({ id: "u1", plan: "enterprise", plan_status: "active" }) === "active"
    && PR.decide("enterprise", "report_save", { flags: { pro_reports: true } }).allowed
    && PR.decide("organization", "report_save", { flags: { pro_reports: true } }).allowed, null);
  const authority = { account_kind: "pro", flag: true, hosted_opt_in: true, policy_version: "pol-s36", version: 1 };
  let current = authority;
  const ledger = new PayerLedger({ payer_id: "pay_s36", period: "2026-12", policy_version: "pol-s36",
    caps: { payer: 100n, members: { m1: 100n }, books: { [view.book_id]: 100n } } },
    { readHostedAuthority: () => current });
  const scope = { member_id: "m1", book_id: view.book_id, tariff_revision: "t1", rate_revision: "s36-fixture",
    policy_version: "pol-s36", membership_version: book.version, current_membership_version: book.version,
    quote_expires_at: T0 + DAY, period: "2026-12", max_nano: 10n, plan_hash: "s36-fixture-plan",
    acceptance: { kind: "quote", ref: "s36-fixture-quote", member_id: "m1", book_id: view.book_id, max_nano: "10",
      rate_revision: "s36-fixture", tariff_revision: "t1", accepted_at: T0, expires_at: T0 + DAY } };
  const decision = ledger.hostedEntitlement(scope);
  const noHoldDuringPreflight = ledger.journal.length === 0;
  const reserve = (key, extra = {}) => ledger.reserve({ key, scope: { ...scope, ...extra }, now: T0 });
  const missing = reserve("missing", { permission: true });
  const held = reserve("allowed", { entitlement_ref: decision.entitlement_ref });
  pass("3.5", "hosted preflight issues a decision before a hold, and a hold records that decision", decision.ok && noHoldDuringPreflight
    && missing.code === "entitlement_required" && held.ok && ledger.journal.length === 1
    && ledger.journal[0].entitlement_ref === decision.entitlement_ref, { decision, missing, held });
  const denied = [
    [{ account_kind: "expired" }, "not_entitled"],
    [{ account_kind: "restricted" }, "not_entitled"],
    [{ hosted_opt_in: false }, "separate_opt_in_required"],
    [{ flag: false }, "not_offered_before_flag"],
  ].map(([change, code], i) => {
    current = { ...authority, ...change, version: i + 2 };
    return [code, ledger.hostedEntitlement(scope).code, reserve(`denied-${i}`, { entitlement_ref: decision.entitlement_ref }).code];
  });
  pass("3.5a", "expired, restricted, opted-out and flag-off accounts have no decision or hold", denied.every(([code, before, after]) => code === before && code === after)
    && ledger.journal.length === 1, denied);
  current = { ...authority, account_kind: "plus", version: 6 };
  const planChanged = reserve("changed", { entitlement_ref: decision.entitlement_ref });
  current = { ...authority, version: 7 };
  const consentRestored = reserve("restored", { entitlement_ref: decision.entitlement_ref });
  pass("3.5b", "a changed plan or restored consent requires a fresh decision", planChanged.code === "stale_entitlement"
    && consentRestored.code === "stale_entitlement" && ledger.journal.length === 1, { planChanged, consentRestored });
  pass("3.6", "an expired or restricted account can never start a hosted run, whatever the reservation", ["expired", "restricted"].every((k) => PR.decide(k, "hosted_specialist_run", { flag: true, hosted_opt_in: true, reservation_ok: true }).allowed === false), null);
  pass("3.7", "personal reports never consume inference on either decider", Object.keys(actions).every((a) => PR.decide("pro", a, { flag: true }).consumes === "none"), null);
}

// ── §4 paid path ───────────────────────────────────────────────────────────
section("§4 view → plan (#862) → quote (#860) → acceptance → reserve (#858) → settle (#859) → receipt, statement");
const NOW = Date.parse("2026-12-15T12:30:00Z");
const M20 = "@cf/openai/gpt-oss-20b";
const planR = AP.compilePlan({ view, book_id: view.book_id, mode: "single", specialists: ["portfolio"], model: M20, consent_version: 1 });
pass("4.1", "a single-specialist plan compiles from the sealed view and binds its hash and membership version", planR.ok && planR.plan.view_hash === view.view_hash && planR.plan.membership_version === book.version, planR);
pass("4.1a", "an edited cutoff invalidates the sealed evidence before compiling", AP.compilePlan({ view: { ...view, cutoff: view.cutoff + 1 }, mode: "deterministic", questions: ["liquidation_shock"], consent_version: 1 }).code === "view_not_sealed", null);
const plan = planR.plan;
const quoteContext = { payer_id: "pay_s36", book_id: view.book_id, remaining_allowance_nano: 50_000_000n, now: NOW, current_view: { ...view, consent_version: 1 } };
{
  const malformed = S.buildQuote(plan.tasks, quoteContext);
  const bound = quoteAnalysisPlan(plan, quoteContext);
  pass("4.2", "the direct quote rejects raw plan tasks; the adapter quotes the compiled plan and binds its hash", malformed.code === "invalid_token_bounds" && bound.ok && bound.quote.plan_hash === plan.plan_hash, { malformed, bound });
}
const estimates = { portfolio: { input_tokens: 1000, output_tokens: 200 } };
const qr = quoteAnalysisPlan(plan, { ...quoteContext, estimates });
const quote = qr.quote;
pass("4.3", "with the adapter, the quote maximum equals the plan's list maximum (tariff ×1, same price book)", qr.ok && quote.maximum.nano === plan.max_list_nano && quote.rate_revision === plan.rate_revision, { q: quote?.maximum, plan: plan.max_list_nano });
{
  const r2 = { revision: "synthetic-s36-later", effective_from: "2026-12-16T00:00:00Z", note: "synthetic", models: { [M20]: { input_usd_per_m: "0.40", output_usd_per_m: "0.60", qualified: false }, "@cf/openai/gpt-oss-120b": { input_usd_per_m: "0.70", output_usd_per_m: "1.50", qualified: false } } };
  const reg = P.createBookRegistry([P.PRICE_BOOK, r2]);
  const later = Date.parse("2026-12-17T00:00:00Z");
  const p2 = AP.compilePlan({ view, mode: "single", specialists: ["portfolio"], model: M20, consent_version: 1 }, null, { registry: reg, now: later }).plan;
  const q2 = quoteAnalysisPlan(p2, { ...quoteContext, estimates, registry: reg, now: later }).quote;
  const stale = quoteAnalysisPlan(plan, { ...quoteContext, estimates, registry: reg, now: later });
  pass("4.4", "the newer price book is pinned to the plan and quote, and an older plan cannot be repriced", p2.rate_revision === r2.revision && q2.rate_revision === r2.revision && p2.max_list_nano === q2.maximum.nano && p2.plan_hash !== plan.plan_hash && stale.code === "new_plan_required", { q2, stale });
}
{
  const acc = ACC.acceptQuote(quote, { member_id: "m1", tariff_revision: "t1", now: NOW, confirmed: true, shown_digest: ACC.quoteDigest(quote) });
  pass("4.5", "the member accepts exactly the quote shown for the selected plan", acc.ok && acc.acceptance.plan_hash === plan.plan_hash, acc);
  const ledger = fixturePayerLedger({ payer_id: "pay_s36", period: "2026-12", policy_version: "pol-s36", tariff_multiplier: 1n, caps: { payer: 100_000_000n, members: { m1: 50_000_000n }, books: { [view.book_id]: 50_000_000n } } });
  const scope = (o = {}) => ({ member_id: "m1", book_id: view.book_id, tariff_revision: "t1", rate_revision: quote.rate_revision, policy_version: "pol-s36", membership_version: plan.membership_version,
    current_membership_version: book.version, quote_expires_at: Date.parse(quote.expires_at), period: "2026-12", max_nano: BigInt(quote.maximum.nano), plan_hash: plan.plan_hash, acceptance: acc.acceptance, ...o });
  pass("4.6", "a stale membership version is refused at reservation", ledger.reserve({ key: "k-stale", scope: scope({ membership_version: plan.membership_version - 1 }), now: NOW }).code === "stale_membership", null);
  const res = reserveFixture(ledger, { key: "k1", scope: scope(), now: NOW });
  pass("4.7", "reservation holds exactly the accepted maximum and binds the plan hash in its fingerprint", res.ok && res.job.max_nano === BigInt(quote.maximum.nano), res);
  pass("4.8", "the same key with another plan hash conflicts (an edited plan cannot reuse a hold)", ledger.reserve({ key: "k1", scope: scope({ plan_hash: "sha256:other" }), now: NOW }).code === "idempotency_conflict", null);
  pass("4.8a", "an accepted quote cannot authorize a different plan under a fresh key", ledger.reserve({ key: "k2", scope: scope({ plan_hash: "sha256:other" }), now: NOW }).code === "acceptance_other_plan", null);
  pass("4.9", "allocation per plan task, then one dispatch", ledger.allocate("k1", plan.tasks.map((t) => ({ task: t.task, max_nano: BigInt(quote.maximum.nano) }))).ok && ledger.dispatch("k1").ok, null);
  const call = { task: plan.tasks[0].task, tool: "read_view", fields: ["positions"], view_hash: plan.view_hash, model: M20, destination: "cloudflare-workers-ai", input_tokens: 900, output_tokens: 150 };
  pass("4.10", "the dispatched call stays inside the plan's scope", AP.authorizeCall(plan, call).ok, AP.authorizeCall(plan, call));
  const receipts = [{ request_id: "rq1", attempt: 1, model: M20, api_variant: "chat", status: "complete", usage: { prompt_tokens: 900, completion_tokens: 150, source: "provider" }, rate_revision: quote.rate_revision }];
  const priced = P.priceRun(receipts, P.PRICE_BOOK, { qualified_override: true });
  const st = ledger.settle("k1", { nano: priced.nano, complete: true, accepted_digest: "sha256:accepted", permission_ok: true, callback_id: "cb1", rate_revision: priced.price_book_revision }, NOW + 60e3);
  pass("4.11", "settlement captures the priced usage once and releases the rest", st.ok && st.charged_nano === priced.nano && st.charged_nano + st.released_nano === BigInt(quote.maximum.nano), st);
  pass("4.12", "a duplicate callback settles nothing more", ledger.settle("k1", { nano: priced.nano, accepted_digest: "sha256:accepted", callback_id: "cb1", rate_revision: priced.price_book_revision }, NOW + 61e3).duplicate === true && ledger.committed() === priced.nano, null);
  const receipt = S.buildReceipt(quote, { lines: priced.lines, taskOf: () => plan.tasks[0].task, settle: { charged_nano: st.charged_nano, released_nano: st.released_nano }, price_version: priced.price_book_revision });
  pass("4.13", "the receipt's billable total equals the ledger capture", receipt.billable_total.nano === st.charged_nano.toString(), receipt.billable_total);
  const unq = P.priceRun(receipts, P.PRICE_BOOK);
  pass("4.14", "without an owner qualification every route is nonbillable (no live billing)", unq.nano === 0n && unq.lines.every((l) => l.reason === "route not qualified for billing"), unq.lines);
}
{
  const det = AP.compilePlan({ view, mode: "deterministic", questions: ["liquidation_shock", "model_comparison"], consent_version: 1 });
  pass("4.15", "a deterministic plan needs no quote, reservation or model call", det.ok && det.plan.max_calls === 0 && det.plan.max_list_nano === "0", det);
}

// ── §5 news permission → plan ──────────────────────────────────────────────
section("§5 news and evidence permission (#853) → analysis plan (#862)");
{
  const at = "2026-12-15T12:00:00Z";
  const ingest = NEWS_SOURCES.map((s) => ({ id: s.source_id, d: NS.decideUse(s, { use: "model_ingestion", audience: "member", territory: "GB", at }) }));
  const anyDenied = ingest.some((x) => !x.d.allowed);
  pass("5.1", "the source register refuses model ingestion for at least one sample source (licensed or unpermitted)", anyDenied, ingest);
  const request = { view, mode: "single", specialists: ["source"], model: M20, consent_version: 1, available: { news_rights: true } };
  const context = {
    book_id: view.book_id, view_hash: view.view_hash, audience: "owner", territory: "GB",
    sources: NEWS_SOURCES,
    claims: NEWS_SOURCES.map((s) => ({ id: s.source_id, source: s.source_id, first_observed_at: "2026-12-02T00:00:00Z" })),
  };
  const spoofed = AP.compilePlan({ ...request, reviewedNews: context });
  const reviewed = AP.compilePlan(request, context);
  pass("5.2", "caller rights cannot admit a source; reviewed context admits the chain and excludes the wire",
    spoofed.ok && spoofed.plan.max_calls === 0 && reviewed.ok && reviewed.plan.max_calls === 1 &&
    reviewed.plan.news.decisions.some((d) => d.source_id === "src_chain" && d.allowed) &&
    reviewed.plan.news.decisions.some((d) => d.source_id === "src_wire" && !d.allowed), reviewed);
  const p0 = AP.compilePlan({ ...request, available: {} });
  pass("5.3", "without reviewed evidence the source task is unavailable before any quote", p0.ok && p0.plan.tasks.length === 0 && p0.plan.unavailable.some((u) => u.task === "source"), p0);
}

// ── §6 connector read boundary ─────────────────────────────────────────────
section("§6 external and local assistant boundary (#867–#870)");
{
  const b = V.clientProjection(view, "browser"), a = V.clientProjection(view, "assistant");
  const strip = (x) => JSON.stringify({ ...x });
  pass("6.1", "the assistant projection carries the same facts as the browser projection", strip(a) === strip(b), { a, b });
  pass("6.2", "no projection carries the tenant id or the snapshot hash", !strip(a).includes(TENANT) && !strip(a).includes(snapV2.snapshot_hash), null);
  pass("6.3", "an MCP read is a non-inference action on plan rights (zero model tokens)", PR.decide("pro", "mcp_read", { flag: true }).inference_tokens === 0, null);
  const rejected = seal(snapV2, book.version, { reads: reads.map((r) => (r.kind === "market" ? { ...r, branch: { height: 101, hash: "0xother", parent_hash: "0xfork" } } : r)) });
  pass("6.4", "a rejected (mixed-branch) view serves no rows to an assistant", rejected.status === "rejected" && V.clientProjection(rejected, "assistant").partitions === null, rejected.status);
}

// ── §7 capacity ────────────────────────────────────────────────────────────
section("§7 membership capacity (#844) ↔ plan capacity (#856)");
{
  // A Free account may link one wallet (tiers.js). The account tables are the
  // count (#1024), and the store checks them before it writes.
  const db = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_free', '${WA}', 1, 1);
    INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_free', '0x${"1".padStart(40, "0")}', '', '', 1, 1)`);
  const store = new D1MembershipStore(db);
  const book_id = (await new D1PortfolioStore(db).createPortfolio("usr_free", { name: "Free" })).portfolio.portfolio_id;
  const joins = [];
  for (let i = 1; i <= 4; i++) {
    const { book: b } = await store.loadBook("usr_free", book_id);
    joins.push(await store.applyChange("usr_free", book_id, { op: "join", chain: 1, address: "0x" + String(i).padStart(40, "0"), source: "linked", effective_at: T0 - DAY, known_at: T0 - DAY }, { expected_version: b.version }));
  }
  const { members } = await store.members("usr_free", book_id);
  pass("7.1", "a Free book holds one linked member; three more are refused as limit_reached before anything is written",
    joins[0].ok && joins.slice(1).every((r) => r.error === "limit_reached" && r.quota_key === "wallets.linked") && members.length === 1, { joins, members });
}

// ── summary ────────────────────────────────────────────────────────────────
const count = (v) => results.filter((r) => r.verdict === v).length;
const summary = { suite: "integration-pi-s36", session: "DFS-20261218-S36", pass: count("PASS"), gap: count("GAP"), fail: count("FAIL"), total: results.length,
  gaps: [...new Set(results.filter((r) => r.verdict === "GAP").map((r) => r.issue))] };
if (JSON_OUT) console.log(JSON.stringify({ summary, results }, null, 1));
else {
  console.log(`\n${summary.pass} passed, ${summary.gap} gap, ${summary.fail} failed (of ${summary.total}). Gaps: ${summary.gaps.join(", ") || "none"}`);
  // The total test/run.mjs reads; a known gap is listed above, not counted.
  console.log(`${summary.pass} passed, ${summary.fail} failed`);
}
process.exit(summary.fail > 0 || (STRICT && summary.gap > 0) ? 1 : 0);
