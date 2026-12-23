import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import { reviewedNews } from './fixtures/portfolio/agent-news.mjs';
// End-to-end acceptance on frozen fixtures: usage, connectors, exports and
// channel consistency (portfolio intelligence #843; criteria C27-C40, C45-C49
// of the acceptance run; issues #845 #848 #856-#870 #872).
//
// One synthetic payer, one synthetic book and three synthetic accounts
// (test/fixtures/e2e-acceptance/usage-connectors.json) are driven through the
// real modules and routes on this revision:
//   worker/lib/usage-pricebook.js, usage-ledger.js, agent-plan.js (#857-#859, #862)
//   worker/lib/portfolio-membership.js, portfolio-cutoff.js (#844, #847)
//   worker/lib/account-export.js, tiers.js, api-keys.js
//   worker/index.js routes: /api/quota, /api/keys, /api/account/export,
//   /api/v1/*, /api/score-explanation, /api/wallet-score, /api/webhooks/stripe
// over the D1 shim (test/d1.mjs) with the real migrations.
//
// No network, no Workers AI, no billing, no OAuth: every fetch is recorded and
// refused, except the repository's frozen empty-wallet upstream fixture
// (test/lib/wallet-score-upstream.mjs), which answers locally; the AI binding
// is a counting stub; the Stripe webhook runs without an API key, so it reads
// only the signed synthetic event.
//
// Output contract (test/lib/run-summary.mjs, test/lib/suite-result.mjs):
//   PASS  [Cnn] <what>
//   FAIL  [Cnn] <what>  →  <detail>
//   GAP   [Cnn] <what main does not implement, file evidence, where it is in progress>
//   VERDICT [Cnn] MET|PARTIAL|GAP|FAIL — <evidence file:line>
//   <passed>/<total> passed, <g> GAP
// GAP is neither PASS nor FAIL. --json prints {criteria:{Cnn:{verdict,evidence,checks,gaps}}}.
//
//   node test/e2e-usage-connectors.mjs [--json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { suiteResult } from "./lib/suite-result.mjs";
import { mcpEnv } from "./fixtures/portfolio/mcp-env.mjs";
import { rehearse } from "./fixtures/portfolio/rehearsal.mjs";
import { McpTestClient } from "../scripts/mcp-test-client.mjs";
import { createMcpServer } from "../worker/mcp/server.js";
import { proposeGrant, confirmGrant, cancelProposal } from "../worker/lib/mcp-grants.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const FX = JSON.parse(fs.readFileSync(path.join(here, "fixtures/e2e-acceptance/usage-connectors.json"), "utf8"));
const JSON_MODE = process.argv.includes("--json");

// ---- network: record every host, refuse everything but the frozen upstream fixture ----
let phase = "init";
const hosts = [];
globalThis.fetch = async (input) => {
  const u = typeof input === "string" ? input : input?.url ?? String(input);
  throw new Error("e2e-usage-connectors: outbound network refused: " + (() => { try { return new URL(u).hostname; } catch { return "?"; } })());
};
// The frozen empty-wallet fixture wraps the refusing fetch: it answers its own
// upstream hosts locally and passes everything else on (to be refused).
await import("./lib/wallet-score-upstream.mjs");
const fixtureFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = typeof input === "string" ? input : input?.url ?? String(input);
  let host = "?";
  try { host = new URL(u).hostname; } catch { /* recorded as ? */ }
  hosts.push({ phase, host });
  return fixtureFetch(input, init);
};

const { D1, KV } = await import("./d1.mjs");
const { default: worker } = await import("../worker/index.js");
const P = await import("../worker/lib/usage-pricebook.js");
const { acceptQuote, acceptRecurring, quoteDigest } = await import("../worker/lib/price-acceptance.js");
const A = await import("../worker/lib/agent-plan.js");
const M = await import("../worker/lib/portfolio-membership.js");
const V = await import("../worker/lib/portfolio-cutoff.js");
const { hashOf } = await import("../worker/lib/pi-hash.js");
const { collectAccountExport } = await import("../worker/lib/account-export.js");
const { getSubscription, requireTier } = await import("../worker/lib/tiers.js");
const { createSession, signSessionToken } = await import("../worker/lib/auth.js");

// ---- result bookkeeping ------------------------------------------------------------
const CRITERIA = {
  C27: "recurring AI authorization has a separate monthly ceiling",
  C28: "AI usage reservation is atomic under concurrent requests",
  C29: "failed agent runs incur no accepted-usage settlement",
  C30: "reversals are idempotent",
  C31: "usage receipts identify payer, model, tokens and price-book version",
  C32: "estimates never exceed the disclosed hard maximum",
  C33: "a pure data read consumes no DeFi Scoring model tokens",
  C34: "MCP cannot trigger paid fallback behaviour",
  C35: "client-selected connectors require explicit disclosure and consent",
  C36: "connector revocation blocks later reads",
  C37: "strict mode sends no data to an unapproved host",
  C38: "local export contains a verifiable snapshot manifest",
  C39: "imported snapshots reject tampered hashes",
  C40: "disconnected analysis can identify snapshot version and provenance",
  C45: "subscription rights are not inferred from old AI allowances",
  C46: "monthly plan changes do not silently rebill prior usage",
  C47: "the same frozen facts produce consistent app and API results",
  C48: "MCP and offline exports reproduce the same permitted fields",
  C49: "mobile recovery preserves privacy and account scope",
};
const R = Object.fromEntries(Object.keys(CRITERIA).map((c) => [c, { checks: [], gaps: [], evidence: null }]));
const out = (s) => { if (!JSON_MODE) console.log(s); };
const big = (_k, v) => (typeof v === "bigint" ? v.toString() : v);
const det = (d) => { try { return JSON.stringify(d, big)?.slice(0, 400); } catch { return String(d); } };
function check(c, what, ok, detail) {
  R[c].checks.push({ what, ok: !!ok, ...(ok ? {} : { detail: det(detail) }) });
  out(ok ? `PASS  [${c}] ${what}` : `FAIL  [${c}] ${what}  →  ${det(detail)}`);
}
function gap(c, reason) { R[c].gaps.push(reason); out(`GAP   [${c}] ${reason}`); }
function evidence(c, e) { R[c].evidence = e; }

// file:line of the first line matching `needle` (string or RegExp), computed from this revision.
function at(rel, needle) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) return `${rel} (absent)`;
  const lines = fs.readFileSync(p, "utf8").split("\n");
  const i = lines.findIndex((l) => (typeof needle === "string" ? l.includes(needle) : needle.test(l)));
  return i < 0 ? `${rel} (no match for ${needle})` : `${rel}:${i + 1}`;
}
// Files under worker/ whose source matches a pattern (sorted, repo-relative).
function grepWorker(re) {
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(e.name) && re.test(fs.readFileSync(p, "utf8"))) hits.push(path.relative(root, p));
    }
  };
  walk(path.join(root, "worker"));
  return hits.sort();
}

// ---- frozen inputs -----------------------------------------------------------------
const NOW = FX.clock.now_ms;
const PERIOD = FX.clock.period;
const PAY = FX.payer;
const REV = P.PRICE_BOOK.revision;
const Q = { qualified_override: true }; // arithmetic on synthetic rates only; live routes stay unqualified
const nano = (s) => BigInt(s);
const mkLedger = (o = {}) => fixturePayerLedger({
  payer_id: PAY.payer_id, period: PERIOD, policy_version: PAY.policy_version, tariff_multiplier: nano(PAY.tariff_multiplier),
  caps: { payer: nano(PAY.caps_nano.payer), members: Object.fromEntries(Object.entries(PAY.caps_nano.members).map(([k, v]) => [k, nano(v)])), books: Object.fromEntries(Object.entries(PAY.caps_nano.books).map(([k, v]) => [k, nano(v)])) },
  ...o,
});
function scope(overrides = {}) {
  const reservation = {
    member_id: "member_alpha", book_id: FX.book.book_id, tariff_revision: PAY.tariff_revision, rate_revision: REV, policy_version: PAY.policy_version,
    membership_version: FX.book.membership_version, current_membership_version: FX.book.membership_version,
    quote_expires_at: FX.clock.quote_expires_ms, period: PERIOD, max_nano: nano(FX.run.reserve_nano), plan_hash: "plan-e2e", ...overrides,
  };
  const quote = { payer_id: PAY.payer_id, book_id: reservation.book_id, rate_revision: reservation.rate_revision,
    tariff_multiplier: PAY.tariff_multiplier, maximum: { nano: String(reservation.max_nano) },
    expires_at: new Date(reservation.quote_expires_at).toISOString() };
  const accepted = acceptQuote(quote, { member_id: reservation.member_id, tariff_revision: reservation.tariff_revision,
    now: NOW, confirmed: true, shown_digest: quoteDigest(quote) });
  if (!accepted.ok) throw new Error(`Fixture quote could not be accepted: ${accepted.code}`);
  return { ...reservation, acceptance: accepted.acceptance };
}
const receipt = (r, o = {}) => ({ request_id: r.request_id, attempt: 1, model: r.model, api_variant: "responses", status: "complete",
  usage: { prompt_tokens: r.prompt_tokens, completion_tokens: r.completion_tokens, source: "provider" }, rate_revision: REV, ...o });
const RECEIPTS = FX.run.receipts.map((r) => receipt(r));
const runToDispatch = (L, key, sc = scope()) => {
  const r = reserveFixture(L, { key, scope: sc, now: NOW });
  if (r.ok && !r.replay) { L.allocate(key, [{ task: "all", max_nano: sc.max_nano }]); L.dispatch(key); }
  return r;
};

// Book and sealed view (shared by C38, C40, C48, C49).
let book = M.emptyBook(FX.book.book_id, FX.book.tenant_id);
const joinLog = [];
for (const [i, a] of FX.book.accounts.entries()) {
  const r = M.applyChange(book, { op: "join", chain: a.chain, address: a.address, source: a.source, role: a.role, flags: { proof: a.proof === true }, effective_at: NOW - 3_600_000 + i, known_at: NOW - 3_600_000 + i },
    { tenant_id: FX.book.tenant_id, expected_version: book.version });
  if (r.ok) book = r.book;
  joinLog.push(r);
}
const snap = M.snapshotAt(book, NOW);
const CUTOFF = FX.view.cutoff_ms;
const reads = [
  ...snap.members.map((m, i) => ({ kind: "wallet", key: m.account_id, outcome: "ok", observed_at: CUTOFF - 60_000 * (i + 1), chain: "eip155:" + m.account_id.split(":")[1],
    branch: { height: 1000 + i, hash: "0x" + String(i + 1).repeat(64) }, rows: [{ asset: "usdc", quantity: ["1250.000001", "0", "77.5"][i] }], input_hash: "sha256:in" + i })),
  { kind: "market", key: "usdc-usd", outcome: "ok", observed_at: CUTOFF - 30_000, chain: null, branch: null, rows: [{ price: "1.0001" }], input_hash: "sha256:mkt" },
];
const viewInput = { tenant_id: FX.book.tenant_id, snapshot: snap, membership_version: book.version, cutoff: CUTOFF, policy: FX.view.policy, reads };
const view = V.sealView(viewInput);

// Worker env over the D1 shim with the real migrations.
const ORIGIN = "https://defiscoring.com";
const aiCalls = [];
const env = {
  HEALTH_DB: new D1(path.join(root, "migrations")),
  DEFI_CACHE: new KV(),
  SESSION_HMAC_KEY: "e2e-session-key",
  ALLOWED_ORIGINS: ORIGIN,
  ETHERSCAN_API_KEY: "stub",
  STRIPE_WEBHOOK_SECRET: FX.stripe.webhook_secret,
  STRIPE_PRICE_ID_PRO: FX.stripe.price_pro,
  STRIPE_PRICE_ID_PLUS: FX.stripe.price_plus,
  AI: { run: async (model) => { aiCalls.push({ phase, model }); return { response: "Synthetic explanation for the e2e fixture." }; } },
};
const db = env.HEALTH_DB;
const sql = (q, ...a) => db.db.prepare(q).run(...a);
const rows = (q, ...a) => db.db.prepare(q).all(...a);
for (const u of Object.values(FX.accounts)) sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)", u.id, u.wallet, NOW, NOW);
async function cookieFor(userId) {
  const s = await createSession(env, { userId, walletAddress: null, request: new Request(ORIGIN + "/") });
  return "ds_session=" + signSessionToken(s.id, env.SESSION_HMAC_KEY);
}
async function call(method, p, { cookie, body, headers } = {}) {
  const h = { origin: ORIGIN, ...(headers || {}) };
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request(ORIGIN + p, { method, headers: h, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)) }), env, { waitUntil() {}, passThroughOnException() {} });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}
function stripeSign(raw) {
  const t = Math.floor(Date.now() / 1000); // the webhook checks tolerance against the real clock; never printed
  const mac = hmac(sha256, new TextEncoder().encode(FX.stripe.webhook_secret), new TextEncoder().encode(`${t}.${raw}`));
  return `t=${t},v1=${Buffer.from(mac).toString("hex")}`;
}
async function deliverSubscription(eventId, userId, price, status = "active") {
  const ev = { id: eventId, type: "customer.subscription.updated", data: { object: {
    id: FX.stripe.subscription, object: "subscription", customer: FX.stripe.customer, status, current_period_end: FX.stripe.period_end_s,
    cancel_at_period_end: false, metadata: { user_id: userId }, items: { data: [{ price: { id: price } }] } } } };
  const raw = JSON.stringify(ev);
  return call("POST", "/api/webhooks/stripe", { body: raw, headers: { "stripe-signature": stripeSign(raw) } });
}


// =====================================================================================
// C27 recurring AI authorization with a separate monthly ceiling (#861)
// =====================================================================================
phase = "C27";
{
  const runMax = nano(FX.concurrency.max_nano_each);
  const consent = { consent_id: "test-recurring", version: 1, payer_id: PAY.payer_id, book_id: FX.book.book_id,
    max_per_run_nano: String(runMax), period_ceiling_nano: String(runMax), rate_revision: REV, end_date: "2026-12-31",
    weekday: "mon", local_time: "09:00", timezone: "UTC", book_version: 1, models: [RECEIPTS[0].model], data_categories: ["positions"] };
  const accepted = acceptRecurring(consent, { member_id: "member_alpha", tariff_revision: PAY.tariff_revision, now: NOW, confirmed: true });
  const ceiling = accepted.acceptance.ceiling_id;
  const ledger = mkLedger();
  const configured = ledger.setCeiling(ceiling, runMax);
  const reservation = { ...scope({ max_nano: runMax }), acceptance: accepted.acceptance, ceiling_id: ceiling };
  const first = reserveFixture(ledger, { key: "test-recurring-1", scope: reservation, now: NOW });
  const second = reserveFixture(ledger, { key: "test-recurring-2", scope: reservation, now: NOW });
  const interactive = reserveFixture(ledger, { key: "test-interactive", scope: scope({ max_nano: runMax }), now: NOW });
  check("C27", "the recurring ceiling refuses a second scheduled hold while an independently confirmed interactive quote still works",
    accepted.ok && configured.ok && first.ok && second.code === "over_ceiling_cap" && interactive.ok,
    { first: first.ok, second: second.code, interactive: interactive.ok });
  gap("C27", "This checks confirmed consent and the fixture ledger. The scheduling service is outside this rehearsal.");
  evidence("C27", at("worker/lib/usage-ledger.js", "const checks = ["));
}

// =====================================================================================
// C28 atomic reservation under concurrent requests (#858)
// =====================================================================================
phase = "C28";
{
  const L = mkLedger();
  const N = FX.concurrency.requests, MAX = nano(FX.concurrency.max_nano_each);
  const arrive = (i) => (async () => {
    // Each request awaits its own I/O before reaching the payer's ledger, so all N are in flight together.
    await new Promise((r) => setImmediate(r));
    return reserveFixture(L, { key: `cc-${i}`, scope: scope({ member_id: i % 2 ? "member_beta" : "member_alpha", max_nano: MAX, plan_hash: `p${i}` }), now: NOW });
  })();
  const res = await Promise.all(Array.from({ length: N }, (_, i) => arrive(i)));
  const won = res.filter((r) => r.ok);
  const cap = nano(PAY.caps_nano.payer);
  check("C28", `${N} concurrent reservations of ${MAX} nano against a ${cap} nano payer cap: exactly ${FX.concurrency.expected_winners} reserve, the rest are refused over_payer_cap`,
    won.length === FX.concurrency.expected_winners && res.filter((r) => !r.ok).every((r) => r.code === "over_payer_cap"), res.map((r) => r.ok || r.code));
  const holds = L.journal.filter((e) => e.kind === "hold").reduce((t, e) => t + e.nano, 0n);
  check("C28", "held total never exceeds the cap: committed() and the journal's holds agree and are ≤ the payer cap",
    L.committed() <= cap && holds === L.committed() && holds === MAX * BigInt(FX.concurrency.expected_winners), { committed: L.committed(), holds });
  for (const m of ["member_alpha", "member_beta"]) {
    if (L.committed((j) => j.member_id === m) > nano(PAY.caps_nano.members[m])) check("C28", `member cap held for ${m}`, false, L.committed((j) => j.member_id === m));
  }
  const replays = await Promise.all(won.map((w) => (async () => { await new Promise((r) => setImmediate(r)); return reserveFixture(L, { key: w.job.key, scope: scope({ member_id: w.job.member_id, max_nano: MAX, plan_hash: `p${w.job.key.slice(3)}` }), now: NOW }); })()));
  check("C28", "the same keys replayed concurrently return the original jobs and add no hold",
    replays.every((r, i) => r.ok && r.replay && r.job.job_id === won[i].job.job_id) && L.journal.filter((e) => e.kind === "hold").length === won.length, replays.map((r) => r.code || r.replay));
  check("C28", "the journal reconciles after the concurrent burst", L.reconcile().ok, L.reconcile());
  // Harness control: a check-then-act store that awaits between read and write over-reserves under the same harness,
  // so the harness can expose a race (the real store passes because its check and hold are one synchronous step).
  const racy = { committed: 0n, async reserve(max) { const used = this.committed; await new Promise((r) => setImmediate(r)); if (used + max > cap) return { ok: false }; this.committed = used + max; return { ok: true }; } };
  const racyRes = await Promise.all(Array.from({ length: N }, () => racy.reserve(MAX)));
  check("C28", "harness control: a racy check-then-act store driven the same way does over-admit (so the harness can detect a race)",
    racyRes.filter((r) => r.ok).length > FX.concurrency.expected_winners, racyRes.filter((r) => r.ok).length);
  gap("C28", "This burst exercises one fixture payer ledger. The Durable Object runtime has its own tests.");
  evidence("C28", at("worker/lib/usage-ledger.js", "reserve({ key, scope, now })"));
}

// =====================================================================================
// C29 failed agent runs: no accepted-usage settlement (#859)
// =====================================================================================
phase = "C29";
{
  for (const st of ["canceled", "timed_out", "rejected"]) {
    const L = mkLedger();
    runToDispatch(L, "f-" + st);
    const priced = P.priceRun(RECEIPTS.map((r) => ({ ...r, status: st })), P.PRICE_BOOK, Q);
    const s = L.settle("f-" + st, { nano: priced.nano, rate_revision: priced.price_book_revision, accepted_digest: null, callback_id: "cb-" + st }, NOW + 1);
    const caps = L.journal.filter((e) => e.kind === "capture");
    check("C29", `a run whose four receipts are all ${st}: zero billable tokens, no capture entry, full hold released, statement 0`,
      priced.nano === 0n && s.charged_nano === 0n && caps.length === 0 && s.released_nano === nano(FX.run.reserve_nano) && L.statement().exact_nano === 0n && L.reconcile().ok, { priced: priced.nano, s, caps });
  }
  {
    // Inference happened (provider-counted tokens) but validation produced no accepted output.
    const L = mkLedger();
    runToDispatch(L, "f-invalid");
    const priced = P.priceRun(RECEIPTS, P.PRICE_BOOK, Q);
    const s = L.settle("f-invalid", { nano: priced.nano, rate_revision: priced.price_book_revision, accepted_digest: null, callback_id: "cb-inv" }, NOW + 1);
    const usage = L.journal.find((e) => e.kind === "usage");
    check("C29", "tokens were consumed but no output was accepted: no customer charge, vendor cost kept separately on the usage entry",
      s.charged_nano === 0n && s.reason === "no accepted output" && usage?.vendor_nano === priced.nano && usage?.nano === 0n && L.statement().exact_nano === 0n, { s, usage });
  }
  {
    const L = mkLedger();
    runToDispatch(L, "f-unknown");
    L.markUncertain("f-unknown");
    const again = L.dispatch("f-unknown");
    const s = L.settle("f-unknown", { nano: null, rate_revision: REV, accepted_digest: null, callback_id: "cb-unk" }, NOW + 2);
    check("C29", "a timeout with an unknown outcome blocks re-dispatch, then settles with missing counters at zero charge",
      again.code === "outcome_unknown" && s.charged_nano === 0n && s.reason === "missing counters" && L.journal.every((e) => e.kind !== "capture"), { again, s });
  }
  {
    const L = mkLedger();
    runToDispatch(L, "f-perm");
    const priced = P.priceRun(RECEIPTS, P.PRICE_BOOK, Q);
    const s = L.settle("f-perm", { nano: priced.nano, rate_revision: priced.price_book_revision, accepted_digest: "sha256:out", permission_ok: false, callback_id: "cb-perm" }, NOW + 1);
    check("C29", "permission lost before delivery: an otherwise accepted output is not settled", s.charged_nano === 0n && s.reason === "permission lost", s);
  }
  gap("C29", "Failure receipts are provided by the fixture. The mock orchestrator is exercised separately by the cross-channel rehearsal.");
  evidence("C29", at("worker/lib/usage-ledger.js", "else if (!priced.accepted_digest) reason"));
}

// =====================================================================================
// C30 reversals are idempotent (#859)
// =====================================================================================
phase = "C30";
let settledLedger = null;
{
  const L = mkLedger();
  runToDispatch(L, "r-1");
  const priced = P.priceRun(RECEIPTS, P.PRICE_BOOK, Q);
  const missingRevision = L.settle("r-1", { nano: priced.nano, accepted_digest: "sha256:accepted-e2e", callback_id: "cb-r1" }, NOW + 1);
  check("C30", "missing rate revision leaves the hold open and the callback available for retry",
    missingRevision.code === "rate_revision_missing" && L.journal.every((e) => e.kind !== "capture"), missingRevision);
  const settlement = { nano: priced.nano, rate_revision: priced.price_book_revision, accepted_digest: "sha256:accepted-e2e", callback_id: "cb-r1" };
  const s = L.settle("r-1", settlement, NOW + 1);
  check("C30", "fixture run settles the verified four-call example: list 0.0029025, capture 0.0145125, release 0.0084375 USD",
    priced.nano === nano(FX.run.expected_list_nano) && s.charged_nano === nano(FX.run.expected_capture_nano) && s.released_nano === nano(FX.run.expected_release_nano), { list: P.usd(priced.nano), s });
  const dupCb = L.settle("r-1", settlement, NOW + 2);
  const r1 = L.refund("r-1", "rf-1", 1_000_000n, NOW + 3);
  const r2 = L.refund("r-1", "rf-1", 1_000_000n, NOW + 4);
  const r3 = L.refund("r-1", "rf-1", 5_000_000n, NOW + 5); // same refund id, different amount
  const rev = L.journal.filter((e) => e.kind === "reversal");
  check("C30", "the same reversal replays, a changed amount conflicts, and exactly one compensating entry posts",
    r1.ok && !r1.duplicate && r2.duplicate === true && r3.code === "refund_id_conflict" && rev.length === 1 && rev[0].nano === -1_000_000n, { r1, r2, r3, rev });
  check("C30", "a duplicate settlement callback adds no second capture", dupCb.duplicate === true && L.journal.filter((e) => e.kind === "capture").length === 1, dupCb);
  const st = L.statement();
  check("C30", "statement after repeated reversals = capture − one reversal (0.0135125 USD exact), journal reconciles",
    st.exact_nano === nano(FX.run.expected_capture_nano) - 1_000_000n && L.reconcile().ok, st);
  const over = L.refund("r-1", "rf-2", nano(FX.run.expected_capture_nano), NOW + 6);
  check("C30", "a second, different reversal cannot exceed what remains captured", over.code === "refund_exceeds_capture" && L.journal.filter((e) => e.kind === "reversal").length === 1, over);
  const Lf = mkLedger();
  runToDispatch(Lf, "r-fail");
  Lf.settle("r-fail", { nano: null, rate_revision: REV, accepted_digest: null }, NOW + 1);
  check("C30", "a reversal against a no-charge (released) run is refused, so it cannot create a credit", Lf.refund("r-fail", "rf-x", 1n, NOW + 2).code === "not_settled", null);
  settledLedger = L;
  evidence("C30", at("worker/lib/usage-ledger.js", "if (this.refunds.has(refund_id))"));
}

// =====================================================================================
// C31 receipts identify payer, model, tokens, price-book version (#857, #860)
// =====================================================================================
phase = "C31";
{
  const L = settledLedger;
  const cap = L.journal.find((e) => e.kind === "capture");
  check("C31", "the capture entry names the payer, member, book, rate (price-book) revision, tariff revision and policy version",
    cap?.payer_id === PAY.payer_id && cap.member_id === "member_alpha" && cap.book_id === FX.book.book_id && cap.rate_revision === REV && cap.tariff_revision === PAY.tariff_revision && cap.policy_version === PAY.policy_version, cap);
  const priced = P.priceRun(RECEIPTS, P.PRICE_BOOK, Q);
  check("C31", "each priced line keeps its request id and model (vendor record), with the 20b and 120b lines priced at their own rates",
    priced.lines.every((l, i) => l.request_id === RECEIPTS[i].request_id && l.vendor_cost_record.model === RECEIPTS[i].model) &&
    priced.lines[0].nano === 2000n * 200n + 350n * 300n && priced.lines[3].nano === 3000n * 350n + 450n * 750n, priced.lines);
  const usage = L.journal.find((e) => e.kind === "usage");
  const lineHasTokens = priced.lines.some((l) => "prompt_tokens" in l || "input_tokens" in l || "usage" in l);
  const journalHasModel = L.journal.some((e) => "model" in e);
  const journalHasTokens = L.journal.some((e) => "prompt_tokens" in e || "input_tokens" in e || "tokens" in e);
  if (lineHasTokens && journalHasModel && journalHasTokens) check("C31", "receipt records carry model and token counts", true);
  else gap("C31", "The raw payer journal and priced lines do not expose the customer-facing model and token receipt together. The receipt projection is tested separately in test/usage-statement.mjs.");
  evidence("C31", at("worker/lib/usage-ledger.js", "this.journal.push({ seq"));
}

// =====================================================================================
// C32 estimates never exceed the disclosed hard maximum (#860, #862, #858)
// =====================================================================================
phase = "C32";
{
  const view0 = { book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version, cutoff: view.cutoff, policy_revision: view.policy_revision, status: view.status };
  const plan = A.compilePlan({ view: view0, mode: "panel", specialists: ["portfolio", "trade_flow", "source"], editor: true, model: "@cf/openai/gpt-oss-20b", consent_version: 1 },
    reviewedNews(view0, [{ id: 'c1', source: 'src-1' }]), { trace: { ...view0, digest: "sha256:synthetic-reconciled-flow" } });
  const maxList = BigInt(plan.plan?.max_list_nano ?? -1);
  const rate = P.rateFor(P.PRICE_BOOK, "@cf/openai/gpt-oss-20b");
  check("C32", "a 3-specialist + editor plan discloses a hard maximum = calls × per-task token limits × rates (4 × (6000×200 + 800×300) nano)",
    plan.ok && plan.plan.max_calls === 4 && maxList === 4n * (6000n * rate.input + 800n * rate.output), plan);
  let seed = 20261216, worst = 0n, viol = 0;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let k = 0; k < 500; k++) {
    const rs = plan.plan.tasks.map((t, i) => receipt({ request_id: `e${k}-${i}`, model: t.model, prompt_tokens: Math.floor(rnd() * (t.limits.input_tokens + 1)), completion_tokens: Math.floor(rnd() * (t.limits.output_tokens + 1)) }));
    const n = P.priceRun(rs, P.PRICE_BOOK, Q).nano;
    if (n > worst) worst = n;
    if (n > maxList) viol++;
  }
  const atLimits = P.priceRun(plan.plan.tasks.map((t, i) => receipt({ request_id: `lim-${i}`, model: t.model, prompt_tokens: t.limits.input_tokens, completion_tokens: t.limits.output_tokens })), P.PRICE_BOOK, Q).nano;
  check("C32", "500 seeded runs within each task's token envelope never price above the disclosed maximum; a run at the limits prices exactly at it",
    viol === 0 && worst <= maxList && atLimits === maxList, { viol, worst, maxList, atLimits });
  const L = mkLedger();
  const held = maxList * nano(PAY.tariff_multiplier);
  runToDispatch(L, "m-1", scope({ max_nano: held }));
  const over = P.priceRun([receipt({ request_id: "big", model: "@cf/openai/gpt-oss-120b", prompt_tokens: 60_000, completion_tokens: 8_000 })], P.PRICE_BOOK, Q).nano;
  const s = L.settle("m-1", { nano: over, rate_revision: REV, accepted_digest: "sha256:x" }, NOW + 1);
  check("C32", "usage priced above the held maximum is never charged (calculation above the cap → zero charge, full release)",
    over * nano(PAY.tariff_multiplier) > held && s.charged_nano === 0n && s.reason === "calculation above the cap", s);
  const L2 = mkLedger();
  reserveFixture(L2, { key: "m-2", scope: scope({ max_nano: held }), now: NOW });
  check("C32", "task allocations summing above the signed maximum are refused before dispatch",
    L2.allocate("m-2", [{ task: "portfolio", max_nano: held }, { task: "editor", max_nano: 1n }]).code === "allocations_exceed_maximum" && L2.dispatch("m-2").code === "no_allocations", null);
  const estimateFields = Object.keys(plan.plan).filter((k) => /estimat|quote/i.test(k));
  if (estimateFields.length) check("C32", `plan exposes an estimate (${estimateFields.join(",")}) ≤ max`, estimateFields.every((k) => BigInt(plan.plan[k]) <= maxList), estimateFields);
  else gap("C32", "The fixture checks the compiled maximum against priced usage. Quote review has separate tests in test/usage-billing.mjs.");
  evidence("C32", at("worker/lib/usage-ledger.js", "else if (charge > j.max_nano) reason"));
}

// =====================================================================================
// C33 a pure data read consumes no DeFi Scoring model tokens (#856, #867)
// =====================================================================================
phase = "C33";
const paidCookie = await cookieFor(FX.accounts.user_paid.id);
{
  const sr = FX.score_row;
  sql("INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, governance, account_age, source_json, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    sr.wallet, sr.score, sr.loan_reliability, sr.liquidity_provision, sr.governance, sr.account_age, JSON.stringify(sr.source_json), sr.computed_at);
  const before = aiCalls.length;
  const reads = [];
  for (const p of ["/api/quota", "/api/account/export", "/api/keys", "/api/v1/coverage", "/api/v1/assets", "/api/v1/corrections", "/api/account/export?address=" + sr.wallet]) {
    const r = await call("GET", p, { cookie: paidCookie });
    reads.push([p, r.status]);
  }
  check("C33", `seven authenticated and public data reads (quota, account export, keys, /api/v1 coverage/assets/corrections, address export) answer without the AI binding: ${aiCalls.length - before} Workers AI calls`,
    aiCalls.length === before && reads.every(([, s]) => s < 500), reads);
  const e1 = await call("GET", "/api/score-explanation?wallet=" + sr.wallet, { cookie: paidCookie });
  const afterFirst = aiCalls.length;
  const e2 = await call("GET", "/api/score-explanation?wallet=" + sr.wallet, { cookie: paidCookie });
  check("C33", "an explanation costs one inference; re-reading it is a cache hit with zero model calls",
    e1.status === 200 && e1.json?.cached === false && afterFirst === before + 1 && e2.status === 200 && e2.json?.cached === true && aiCalls.length === afterFirst, { e1: e1.json, e2: e2.json, calls: aiCalls.length - before });
  const view0 = { book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version, cutoff: view.cutoff, policy_revision: view.policy_revision, status: view.status };
  const d = A.compilePlan({ view: view0, mode: "deterministic", questions: ["liquidation_shock", "flow_pnl", "model_comparison"], consent_version: 1 });
  check("C33", "a deterministic plan over the frozen book has zero model calls and zero maximum price",
    d.ok && d.plan.max_calls === 0 && d.plan.max_list_nano === "0" && d.plan.deterministic.every((t) => t.calls === 0), d);
  evidence("C33", at("worker/handlers/explain.js", "const hit = await env.DEFI_CACHE.get(cacheKey)"));
}

// =====================================================================================
// C34 MCP cannot trigger paid fallback (#867) / C35 connector disclosure + consent (#868, #869)
// =====================================================================================
phase = "C34";
const mcp = mcpEnv();
const host = { id: "test-reference-host", name: "Reference host", external: true };
const clientFor = (grant) => new McpTestClient({ endpoint: "https://mcp.invalid/mcp",
  fetch: (request) => mcp.server.fetch(request), tokenProvider: async () => grant.token_for_oauth_layer });
const connectorGrant = mcp.grant({ host });
const connector = clientFor(connectorGrant);
{
  const before = hosts.length;
  let refused = false;
  try { createMcpServer({ AI: {} }); } catch (error) { refused = error instanceof TypeError; }
  const connected = await connector.connect();
  const snapshot = await connector.call("get_portfolio_snapshot", { book: "book_north" });
  check("C34", "the MCP snapshot exercises the actual read and charges only fixture data units",
    connected.ok && snapshot.ok && snapshot.data.revision === "pr-north-2"
    && mcp.dataQuota.used.get(connectorGrant.grant_id) === 2, { connected: connected.ok, revision: snapshot.data?.revision });
  check("C34", "the MCP server declines an inference dependency and the read has no network fallback",
    refused && hosts.length === before, { refused, additionalFetches: hosts.length - before });
  evidence("C34", at("worker/mcp/server.js", "export function createMcpServer"));
}
phase = "C35";
{
  const count = mcp.gs.grants.size;
  const options = { user: "usr_a", now: mcp.clock, random: mcp.random };
  const proposal = proposeGrant(mcp.gs, { ...options, tenant: mcp.tenants.get("ten_fixture_a"), host,
    scopes: ["portfolio:read"], books: ["book_north"], ownedBooks: ["book_north"],
    purpose: "portfolio_review", revision: "pr-north-2", expires_at: mcp.clock + 60_000 });
  check("C35", "the consent preview names the recipient, selected book and outgoing fields before issuing anything",
    proposal.ok && proposal.preview.recipient === host.id && proposal.preview.books.join() === "book_north"
    && proposal.preview.outgoing_fields.get_portfolio_snapshot.includes("subtotal_usd") && mcp.gs.grants.size === count, null);
  cancelProposal(mcp.gs, proposal.proposal_id, options);
  check("C35", "cancelling a consent preview leaves no new grant",
    confirmGrant(mcp.gs, proposal.proposal_id, options).code === "no_proposal" && mcp.gs.grants.size === count, null);
  gap("C35", "The OAuth consent screen and live host policies are outside the synthetic fixture.");
  evidence("C35", at("worker/lib/mcp-grants.js", "export function proposeGrant"));
}

// =====================================================================================
// C45 subscription rights are not inferred from old AI allowances (#856)
// =====================================================================================
phase = "C45";
{
  const u = FX.accounts.user_lapsed;
  sql("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'plus', 'canceled', ?, ?, ?)", u.id, NOW - 86_400_000, NOW - 9e9, NOW);
  sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'ai.explain.day', ?, ?, ?)", u.id, u.legacy_ai_explain_used, Date.now() - 1000, Date.now() + 86_400_000);
  const sub = await getSubscription(env, u.id);
  check("C45", "a lapsed Plus account with 150 legacy AI explanations used resolves to the free tier", sub.tier === "free", sub);
  const ck = await cookieFor(u.id);
  const q = await call("GET", "/api/quota", { cookie: ck });
  check("C45", "/api/quota reports tier free with the legacy AI allowance at its free limit (0), the 150 used shown as used, not as a right",
    q.status === 200 && q.json.tier === "free" && q.json.quotas["ai.explain.day"].limit === 0 && q.json.quotas["ai.explain.day"].remaining === 0 && q.json.quotas["bulk_api.requests.day"].limit === 0, q.json);
  const k = await call("POST", "/api/keys", { cookie: ck, body: { name: "lapsed" } });
  check("C45", "the lapsed account cannot mint an API key (a Plus right) on the strength of its old allowance", k.status === 402 && k.json?.error === "api_access_not_in_plan", k);
  const gate = await requireTier(u.id, "pro", env);
  check("C45", "requireTier('pro') refuses with 402 upgrade_required", gate instanceof Response && gate.status === 402, gate?.status);
  const other = FX.accounts.user_other;
  sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'ai.explain.day', 20, ?, ?)", other.id, Date.now() - 1000, Date.now() + 86_400_000);
  check("C45", "an account with no subscription row but a used AI allowance is free, not inferred from the counter", (await getSubscription(env, other.id)).tier === "free", null);
  evidence("C45", at("worker/lib/tiers.js", "export async function getSubscription"));
}

// =====================================================================================
// C46 monthly plan changes do not silently rebill prior usage (#856, #859)
// =====================================================================================
phase = "C46";
let paidKey = null;
{
  const u = FX.accounts.user_paid;
  const w1 = await deliverSubscription("evt_e2e_pro", u.id, FX.stripe.price_pro);
  check("C46", "signed synthetic subscription event sets Pro (webhook, no Stripe API key, no outbound call)", w1.status === 200 && (await getSubscription(env, u.id)).tier === "pro", w1);
  sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'ai.explain.day', 7, ?, ?)", u.id, NOW, Date.now() + 86_400_000);
  sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'simulator.runs.day', 4, ?, ?)", u.id, NOW, Date.now() + 86_400_000);
  const usageRows = () => JSON.stringify(rows("SELECT quota_key, used, window_start, window_end FROM tier_quotas WHERE user_id = ? ORDER BY quota_key", u.id));
  const priorUsage = usageRows();
  const L = mkLedger();
  runToDispatch(L, "pc-1");
  const priced = P.priceRun(RECEIPTS, P.PRICE_BOOK, Q);
  L.settle("pc-1", { nano: priced.nano, rate_revision: priced.price_book_revision, accepted_digest: "sha256:pc", callback_id: "cb-pc" }, NOW + 1);
  const stmt = JSON.stringify(L.statement(), big), journal = JSON.stringify(L.journal, big);
  const w2 = await deliverSubscription("evt_e2e_plus", u.id, FX.stripe.price_plus);
  const w2b = await deliverSubscription("evt_e2e_plus", u.id, FX.stripe.price_plus);
  check("C46", "upgrade Pro → Plus mid-period: tier changes, prior usage counters are byte-identical, a redelivered event is idempotent",
    w2.status === 200 && (await getSubscription(env, u.id)).tier === "plus" && usageRows() === priorUsage && w2b.json?.idempotent === true, { w2: w2.json, w2b: w2b.json });
  const stale = reserveFixture(L, { key: "pc-2", scope: scope({ policy_version: "pol-e2e-2" }), now: NOW + 2 });
  check("C46", "after the plan change the settled period's journal and statement are unchanged; new-policy work is refused on the old ledger (stale_policy), not re-priced into it",
    stale.code === "stale_policy" && JSON.stringify(L.statement(), big) === stmt && JSON.stringify(L.journal, big) === journal, stale);
  const next = mkLedger({ period: FX.clock.next_period, policy_version: "pol-e2e-2" });
  check("C46", "the next month starts a fresh ledger at zero; the prior period's statement still totals 0.01 USD (0.0145125 exact)",
    next.statement().exact_nano === 0n && L.statement().exact_nano === nano(FX.run.expected_capture_nano) && L.statement().total_usd === "0.01", { next: next.statement(), prev: L.statement() });
  const newBook = { ...P.PRICE_BOOK, revision: "synthetic-2027-01-01" };
  const old = P.classifyReceipt(RECEIPTS[0], newBook, Q);
  check("C46", "a receipt recorded under the old price-book revision is not re-priced at a new revision (nonbillable: rate revision mismatch)",
    !old.billable && old.nano === 0n && old.reason === "rate revision mismatch", old);
  const w3 = await deliverSubscription("evt_e2e_cancel", u.id, FX.stripe.price_plus, "canceled");
  check("C46", "cancellation changes the tier to free and leaves prior usage counters untouched", w3.status === 200 && (await getSubscription(env, u.id)).tier === "free" && usageRows() === priorUsage, w3.json);
  await deliverSubscription("evt_e2e_plus_again", u.id, FX.stripe.price_plus);
  evidence("C46", at("worker/handlers/billing.js", "async function upsertSubscriptionRow"));
}

// =====================================================================================
// C36 connector revocation blocks later reads (#867-#869; REST key is the only client credential on main)
// =====================================================================================
phase = "C36";
{
  const u = FX.accounts.user_paid;
  const created = await call("POST", "/api/keys", { cookie: paidCookie, body: { name: "e2e-client" } });
  paidKey = created.json?.api_key;
  const otherCk = await cookieFor(FX.accounts.user_other.id);
  sql("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'plus', 'active', ?, ?)", FX.accounts.user_other.id, NOW, NOW);
  const otherKey = (await call("POST", "/api/keys", { cookie: otherCk, body: { name: "other-client" } })).json?.api_key;
  const W = FX.accounts.user_other.wallet;
  const bearer = (k) => ({ authorization: "Bearer " + k });
  const before = await call("GET", "/api/wallet-score?wallet=" + W, { headers: bearer(paidKey) });
  const del = await call("DELETE", "/api/keys/" + created.json?.id, { cookie: paidCookie });
  const after = await call("GET", "/api/wallet-score?wallet=" + W, { headers: bearer(paidKey) });
  check("C36", "a client key reads (200), is revoked by its owner, and the next read with it is refused 401 api_key_revoked",
    created.status === 201 && before.status === 200 && del.json?.revoked === true && after.status === 401 && after.json?.error === "api_key_revoked", { created: created.status, before: before.status, del: del.json, after: after.json });
  const otherAfter = await call("GET", "/api/wallet-score?wallet=" + W, { headers: bearer(otherKey) });
  check("C36", "revoking one account's client key leaves another account's independently issued key working", otherAfter.status === 200, otherAfter.status);
  const reuse = await call("DELETE", "/api/keys/" + created.json?.id, { cookie: otherCk });
  check("C36", "another account cannot revoke (or probe) the first account's key: 404 not_found", reuse.status === 404, reuse);
  const independent = clientFor(mcp.grant({ host: { ...host, id: "test-independent-host" } }));
  await independent.connect();
  mcp.revoke(connectorGrant.grant_id);
  const revoked = await connector.call("get_portfolio_snapshot", { book: "book_north" });
  const permitted = await independent.call("get_portfolio_snapshot", { book: "book_north" });
  check("C36", "the withdrawn connector receives no snapshot on its next call and an independent grant still reads",
    !revoked.ok && revoked.outcome === "revoked" && !revoked.data && permitted.ok, null);
  gap("C36", "The reference client uses a fixture grant store. Durable revocation is a separate deployment prerequisite.");
  evidence("C36", at("worker/lib/api-keys.js", 'if (row.revoked_at) return { error: "api_key_revoked"'));
}

// =====================================================================================
// C37 strict mode sends no data to an unapproved host (#843, #845, #869)
// =====================================================================================
phase = "C37";
{
  const view0 = { book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version, cutoff: view.cutoff, policy_revision: view.policy_revision, status: view.status };
  const ext = A.compilePlan({ view: view0, mode: "single", specialists: ["portfolio"], model: "@cf/openai/gpt-oss-20b", consent_version: 1, destination: "api.unapproved-llm.example" });
  check("C37", "the plan compiler denies an inference destination other than Cloudflare Workers AI", !ext.ok && ext.code === "destination_denied", ext);
  const offFixture = hosts.filter((h) => !["C36", "C47"].includes(h.phase));
  check("C37", `routes and modules driven for C27-C35, C45, C46 (quota, keys, exports, /api/v1, explanation, Stripe webhook, ledger, plan) contacted ${offFixture.length} hosts`,
    offFixture.length === 0, offFixture);
  const strict = mcp.grant({ tenant: "ten_strict", host });
  check("C37", "a strict tenant cannot issue a grant to the external fixture host",
    strict.code === "strict_tenant_blocks_external_host" && !strict.token_for_oauth_layer, null);
  gap("C37", "The strict MCP test covers fixture consent. Real host and tenant egress policy qualification remains separate.");
  evidence("C37", at("worker/lib/agent-plan.js", "if (req.destination && !ALLOWED_DESTINATIONS.includes(req.destination))"));
}

// =====================================================================================
// C38 local export manifest / C39 tampered import / C40 version and provenance (#870)
// =====================================================================================
phase = "C38";
{
  const { view_hash, ...body } = view;
  check("C38", "the sealed portfolio view is a self-verifying manifest: re-hashing its body reproduces view_hash", hashOf(body) === view_hash && /^sha256:[0-9a-f]{64}$/.test(view_hash), view_hash);
  const tampered = JSON.parse(JSON.stringify(body));
  tampered.partitions.find((p) => p.rows?.[0]?.quantity === "1250.000001").rows[0].quantity = "1250.000002";
  check("C38", "changing one byte of one quantity changes the digest (tampering is detectable from the manifest)", hashOf(tampered) !== view_hash, null);
  check("C38", "sealing the same frozen inputs twice yields the same manifest digest", V.sealView(viewInput).view_hash === view_hash, null);
  // Seed the synthetic book into the account tables and read the account export the way a user downloads it.
  const u = FX.accounts.user_paid;
  sql("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES ('pf-e2e', ?, 'E2E book', 'USD', ?, ?)", u.id, NOW, NOW);
  sql("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES ('ps-e2e', 'pf-e2e', 'address', ?, 'primary', ?)", FX.book.accounts[0].address, NOW);
  sql("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, file_sha256, preview_json, created_at) VALUES ('pr-e2e', 'pf-e2e', 'ps-e2e', 'confirmed', 'sha-e2e', '{}', ?)", NOW);
  sql("INSERT INTO portfolio_positions (portfolio_id, source_id, run_id, chain, asset_id, raw_ref, quantity, as_of, provenance_json, created_at) VALUES ('pf-e2e', 'ps-e2e', 'pr-e2e', 'ethereum', 'asset:usdc', 'USDC', '1250.000001', ?, ?, ?)", new Date(CUTOFF - 60_000).toISOString(), JSON.stringify({ source: "address", source_id: "ps-e2e", read: "fixture" }), NOW);
  const ex = await collectAccountExport(db, u.id);
  const route = await call("GET", "/api/account/export", { cookie: paidCookie });
  const manifestKeys = (o) => Object.keys(o || {}).filter((k) => /manifest|digest|checksum|sha256|hash|schema_version|export_version/i.test(k));
  const found = [...manifestKeys(ex), ...manifestKeys(route.json)];
  if (found.length) check("C38", `account export carries manifest fields (${found.join(",")})`, true);
  else gap("C38", "The routed account export has no snapshot manifest. The separate offline evidence packet is covered by test/offline-packet.mjs.");
  evidence("C38", at("worker/lib/portfolio-cutoff.js", "return Object.freeze({ ...body, view_hash: hashOf(body) })"));

  phase = "C39";
  gap("C39", "The routed account export has no packet import path. The standalone offline reader's tamper checks are in test/offline-packet.mjs.");
  evidence("C39", at("worker/lib/portfolio-cutoff.js", "export function clientProjection"));

  phase = "C40";
  check("C40", "the sealed view names its schema, membership version, membership snapshot hash, policy revision, cutoff and a deterministic job id",
    view.schema === "portfolio-view/1" && view.membership_version === book.version && view.snapshot_hash === snap.snapshot_hash && view.policy_revision === FX.view.policy.revision && view.cutoff === CUTOFF &&
    view.job_id === V.jobIdFor({ tenant_id: FX.book.tenant_id, book_id: FX.book.book_id, membership_version: book.version, cutoff: CUTOFF, policy_revision: FX.view.policy.revision }), { schema: view.schema, mv: view.membership_version, job: view.job_id });
  check("C40", "every partition in the view keeps its observation time, branch and input hash (provenance) at or before the cutoff",
    view.partitions.every((p) => p.state === "ok" && p.observed_at <= CUTOFF && p.input_hash) && view.status === "complete", view.partitions.map((p) => [p.key, p.state, p.observed_at]));
  const pos = ex.portfolios?.[0]?.positions?.[0];
  check("C40", "the account export keeps each position's provenance and as-of time", pos?.provenance?.source_id === "ps-e2e" && pos?.as_of === new Date(CUTOFF - 60_000).toISOString() && pos?.quantity === "1250.000001", pos);
  gap("C40", "The routed account export does not carry the sealed view hash, membership version and cutoff. The separate offline packet includes its revision, cutoff and evidence index.");
  evidence("C40", at("worker/lib/portfolio-cutoff.js", "schema: 'portfolio-view/1'"));
}

// =====================================================================================
// C47 the same frozen facts produce consistent app and API results (#872)
// =====================================================================================
phase = "C47";
{
  const W = "0x00000000000000000000000000000000000000e2";
  const ck = await cookieFor(FX.accounts.user_other.id);
  const otherKey = (await call("POST", "/api/keys", { cookie: ck, body: { name: "c47" } })).json?.api_key;
  const app = await call("GET", "/api/wallet-score?wallet=" + W, { cookie: ck });
  const api = await call("GET", "/api/wallet-score?wallet=" + W, { headers: { authorization: "Bearer " + otherKey } });
  const VOLATILE = /^(scanned_at|computed_at|generated_at|timestamp|fetched_at|as_of|cache|cached|duration_ms|latency_ms|request_id)$/;
  const diffs = [], excluded = new Set();
  const walk = (a, b, p) => {
    if (a && b && typeof a === "object" && typeof b === "object") {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { if (VOLATILE.test(k)) excluded.add(p ? p + "." + k : k); else walk(a[k], b[k], p ? p + "." + k : k); }
    } else if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push({ path: p, app: a, api: b });
  };
  walk(app.json, api.json, "");
  const leaves = (o) => (o && typeof o === "object" ? Object.values(o).reduce((n, v) => n + leaves(v), 0) : 1);
  check("C47", `app (session/anonymous) and API (keyed) reads of one wallet over the frozen upstream fixture agree field by field (${leaves(app.json)} leaves compared; excluded as volatile: ${[...excluded].sort().join(", ") || "none"})`,
    app.status === 200 && api.status === 200 && diffs.length === 0, { app: app.status, api: api.status, diffs: diffs.slice(0, 5) });
  const v1Route = await call("GET", "/api/v1/coverage");
  check("C47", "the /api/v1 read surface answers on the same store without a session (typed JSON, no 5xx)", v1Route.status < 500 && v1Route.json && typeof v1Route.json === "object", v1Route.status);
  gap("C47", "The frozen portfolio facts use the cross-channel fixture for REST, hosted explanation, MCP and offline replay. The D1 portfolio store is still outside the routed comparison.");
  evidence("C47", at("worker/index.js", 'url.pathname === "/api/wallet-score"'));
}

// =====================================================================================
// C48 MCP and offline exports reproduce the same permitted fields (#867, #870, #872)
// =====================================================================================
phase = "C48";
{
  const browser = V.clientProjection(view, "browser");
  const assistant = V.clientProjection(view, "assistant");
  check("C48", "the assistant projection of the frozen view carries exactly the browser projection's permitted fields and values",
    JSON.stringify(browser) === JSON.stringify(assistant) && !browser.error, { browser: Object.keys(browser), assistant: Object.keys(assistant) });
  const internal = ["input_hash", "branch", "observed_at", "tenant_id", "snapshot_hash", "policy_revision"];
  const leaked = [JSON.stringify(assistant)].flatMap((s) => internal.filter((k) => s.includes(`"${k}"`)));
  check("C48", "the assistant projection omits internal provenance fields (input hashes, branches, tenant) and serves opaque ids only", leaked.length === 0, leaked);
  // The market read cites a different block hash at the same height as the eip155:1 wallet read: mixed branches.
  const rejectedView = V.sealView({ ...viewInput, reads: viewInput.reads.map((r) => (r.kind === "market" ? { ...r, chain: "eip155:1", branch: { height: 1000, hash: "0x" + "f".repeat(64) } } : r)) });
  const rb = V.clientProjection(rejectedView, "browser"), ra = V.clientProjection(rejectedView, "assistant");
  check("C48", "a rejected (mixed-branch) view serves no rows to either audience", rejectedView.status === "rejected" && rb.partitions === null && ra.partitions === null, { status: rejectedView.status, rb: rb.reason, ra: ra.reason });
  const parity = await rehearse();
  check("C48", "the reference MCP client and offline reader agree on every shared fact in the portfolio rehearsal",
    parity.cases.filter((c) => ["local_mcp", "offline_packet"].includes(c.channel))
      .every((c) => ["equal", "equal_value_different_format", "omitted_by_policy"].includes(c.result))
    && !parity.restricted.local_mcp && !parity.restricted.offline_packet
    && parity.facts.local_mcp.revision === parity.facts.offline_packet.revision, null);
  gap("C48", "Both channels pass the synthetic rehearsal. The routed account export and live MCP service have separate qualification gates.");
  evidence("C48", at("worker/lib/portfolio-cutoff.js", "export function clientProjection"));
}

// =====================================================================================
// C49 mobile recovery preserves privacy and account scope (#845)
// =====================================================================================
phase = "C49";
{
  const primary = M.canonicalAccount(FX.book.accounts[0].chain, FX.book.accounts[0].address);
  const rm = (b, opts) => M.applyChange(b, { op: "remove", account_id: primary, effective_at: NOW, known_at: NOW }, { tenant_id: FX.book.tenant_id, expected_version: b.version, ...opts });
  const noRecovery = rm(book, {});
  check("C49", "removing the primary login outside the recovery path is refused", !noRecovery.ok && noRecovery.code === "primary_login_requires_recovery", noRecovery);
  const foreign = M.applyChange(book, { op: "remove", account_id: primary, effective_at: NOW, known_at: NOW }, { tenant_id: FX.book.other_tenant_id, expected_version: book.version, recovery_path: true });
  const addrs = FX.book.accounts.map((a) => a.address.toLowerCase());
  check("C49", "a recovery attempt from another tenant gets not_found (the book's existence is not revealed) and its log carries no address",
    !foreign.ok && foreign.code === "not_found" && !addrs.some((a) => JSON.stringify(foreign.log).includes(a)) && !JSON.stringify(foreign.log).includes(FX.book.book_id), foreign);
  const rec = rm(book, { recovery_path: true });
  const before = M.membersAt(book, NOW).filter((m) => m.account_id !== primary).map((m) => [m.account_id, m.source, JSON.stringify(m.flags)]);
  const after = rec.ok ? M.membersAt(rec.book, NOW + 1).map((m) => [m.account_id, m.source, JSON.stringify(m.flags)]) : null;
  check("C49", "recovery on the owner's own book removes only the primary login: the watched and imported members keep their source and flags, version +1",
    rec.ok && rec.book.version === book.version + 1 && JSON.stringify(after) === JSON.stringify(before), { before, after });
  check("C49", "recovery logs carry opaque references only (no address, no book id)",
    rec.ok && /^book_[0-9a-f]{16}$/.test(rec.log.book) && /^acct_[0-9a-f]{16}$/.test(rec.log.account) && !addrs.some((a) => JSON.stringify(rec.log).includes(a)), rec.log);
  const beforeRecovery = NOW - 1;
  check("C49", "the snapshot as known before recovery retains its membership revision and hash",
    rec.ok && M.snapshotAt(rec.book, beforeRecovery, beforeRecovery).snapshot_hash
      === M.snapshotAt(book, beforeRecovery, beforeRecovery).snapshot_hash, null);
  const handoff = grepWorker(/handoff|wallet[_-]?chooser/i);
  gap("C49", `no mobile wallet handoff/return path on main (worker/ matches: ${handoff.length ? handoff.join(", ") : "none"}): wallet-chooser multi-select, expired handoff, account change on return and selection survival on reload (#845 acceptance 1-2) are untested; only the membership recovery rule (${at("worker/lib/portfolio-membership.js", "primary_login_requires_recovery")}) exists`);
  evidence("C49", at("worker/lib/portfolio-membership.js", "if (tenant_id !== book.tenant_id) return refuse('not_found')"));
}

// ---- verdicts ------------------------------------------------------------------------
const order = Object.keys(CRITERIA);
let passed = 0, failed = 0, gaps = 0;
const summary = {};
for (const c of order) {
  const r = R[c];
  const p = r.checks.filter((x) => x.ok).length, f = r.checks.length - p;
  passed += p; failed += f; gaps += r.gaps.length;
  const verdict = f ? "FAIL" : p && r.gaps.length ? "PARTIAL" : p ? "MET" : "GAP";
  summary[c] = { verdict, criterion: CRITERIA[c], evidence: r.evidence, checks: r.checks, gaps: r.gaps };
}
if (JSON_MODE) {
  console.log(JSON.stringify({ suite: "e2e-usage-connectors", fixture: "test/fixtures/e2e-acceptance/usage-connectors.json", passed, failed, gaps, criteria: summary }, null, 2));
  if (failed) process.exitCode = 1;
} else {
  console.log("");
  for (const c of order) console.log(`VERDICT [${c}] ${summary[c].verdict} — ${CRITERIA[c]}; ${summary[c].evidence}`);
  console.log(`\n${passed}/${passed + failed} passed, ${gaps} GAP`);
  suiteResult(passed, failed);
}
