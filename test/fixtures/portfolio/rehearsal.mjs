// Cross-channel rehearsal harness for #872. One synthetic book, one allowed
// evidence manifest, seven channels, each projected and digested separately,
// then normalized to the same fact keys and compared to the first-party value.
// No network, no live host, no live model: the hosted channel uses a mock
// Workers AI binding and the host profiles use the fixture MCP server.
import { fixturePayerLedger } from "../hosted-authorization.mjs";
import { mcpEnv } from "./mcp-env.mjs";
import * as G from "../../../worker/lib/mcp-grants.js";
import { POSITIONS, VALUATION, PERIODS, T0 } from "./book.mjs";
import { McpTestClient } from "../../../scripts/mcp-test-client.mjs";
import { readPacket } from "../../../scripts/offline-reader.mjs";
import { buildPacket } from "../../../worker/lib/offline-packet.js";
import { routeV2 } from "../../../worker/lib/ratings-v2.js";
import { buildStore, quotaCounter, AUTH_A, T0 as DIST_T0 } from "../distribution/store.mjs";
import * as A from "../../../worker/lib/agent-plan.js";
import * as O from "../../../worker/lib/agent-orchestrator.js";
import { decide as planDecide } from "../../../worker/lib/plan-rights.js";
import { PRICE_BOOK } from "../../../worker/lib/usage-pricebook.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";
import { dec } from "../../../worker/lib/loan-health.js";

export const CHANNELS = ["first_party", "hosted_explanation", "rest", "host_chatgpt", "host_claude", "local_mcp", "offline_packet"];
export const FACTS = ["revision", "cutoff", "subtotal_usd", "subtotal_denominator", "breached_scope", "breached_hf", "breached_deficit_usd", "pnl_usd", "linked_return_pct", "unsupported", "evidence", "stress_scope_a_-15"];
export const RESTRICTED = /advisor note|Fixture Client|0x0000000000|mcp_[0-9a-f]{8}/;

// Why a channel may omit a fact. Anything missing without an entry here fails.
export const OMISSIONS = {
  hosted_explanation: { cutoff: "explanation cites the pinned view, not a timestamp", subtotal_usd: "explanation states verified claims only", subtotal_denominator: "same",
    breached_deficit_usd: "no deficit claim kind in the specialist schema", pnl_usd: "trade-flow specialist not in the single-specialist plan", linked_return_pct: "trade-flow specialist not in the single-specialist plan", unsupported: "coverage sentence inserted by code, not a structured field",
    evidence: "explanations cite source ids only for source claims", "stress_scope_a_-15": "scenario output is deterministic; not restated by the model", breached_scope: "uses the account-scope label of the view" },
  rest: { revision: "REST v2 reads rating revisions, not portfolio revisions", cutoff: "REST timing is the evidence block time", subtotal_usd: "no portfolio route in REST v2 (#797 scope)",
    subtotal_denominator: "same", breached_scope: "same", breached_hf: "same", breached_deficit_usd: "same", pnl_usd: "same", linked_return_pct: "same", unsupported: "same", evidence: "REST evidence ids are rating evidence (EX-104)" },
  offline_packet: { "stress_scope_a_-15": "the packet carries the base revision only; scenarios are not exported" },
};

const H = 3600_000;
const M20 = "@cf/openai/gpt-oss-20b";

function mockBinding(hf, account_scope = "lend_fixture|W2|account") {
  const b = { calls: 0, async run() { b.calls++; return { choices: [{ message: { content: JSON.stringify({ claims: [{ id: "p1", kind: "health_factor", account_scope, value: hf, direction: "higher_is_safer", book_id: "book_north", sources: [] }], summary: "" }) }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 350 } }; }, lookup: () => null };
  return b;
}

export async function rehearse() {
  const env = mcpEnv();
  const north = env.pstore.books.get("book_north");
  const rev = north.revisions[north.revisions.length - 1];
  const manifest = { book: "book_north", revision: rev.revision, cutoff: rev.cutoff, evidence: rev.provenance.map((p) => p.id), exclusions: rev.unsupported };
  const raw = {}, facts = {}, digests = {};
  const ledger = fixturePayerLedger({ payer_id: "pay_a", period: "2026-12", caps: { payer: 100_000_000n, members: { usr_a: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-1", tariff_multiplier: 5n });
  const actions = [];
  const captures = () => ledger.journal.filter((e) => e.kind === "capture" && e.nano > 0n).length;
  const act = (channel, action, fn) => async (...a) => { const before = captures(); const r = await fn(...a); actions.push({ channel, action, debit: captures() > before }); return r; };

  // 1. First party (web view): the revision itself.
  const fpBreached = rev.loans.scopes.find((s) => s.state === "breached");
  const { notes, client_name, addresses, flows, claims, scenarios, model_basis, ...webView } = rev;
  raw.first_party = webView;
  facts.first_party = { revision: rev.revision, cutoff: rev.cutoff, subtotal_usd: rev.subtotal_usd, subtotal_denominator: `${rev.coverage.holdings_assessed}/${rev.coverage.holdings_total}`,
    breached_scope: fpBreached.scope, breached_hf: fpBreached.health_factor, breached_deficit_usd: fpBreached.deficit_usd, pnl_usd: rev.flow.pnl_usd, linked_return_pct: rev.flow.linked_return_pct, unsupported: rev.unsupported.join(),
    evidence: manifest.evidence.join(), "stress_scope_a_-15": north.scenarios.get("ethx_-15").result.scopes.find((s) => s.scope.includes("W1")).health_factor };
  await act("first_party", "open", async () => null)();

  // 2. MCP host profiles and the local profile, through the reference client.
  const hosts = { host_chatgpt: { id: "host_chatgpt", name: "ChatGPT", external: true }, host_claude: { id: "host_claude", name: "Claude", external: true }, local_mcp: { id: "host_reference_client", name: "Reference client", external: true } };
  const grants = {}, clients = {};
  for (const [ch, host] of Object.entries(hosts)) {
    grants[ch] = env.grant({ host, scopes: ["portfolio:read", "models:compare", "flows:read", "claims:read"] });
    clients[ch] = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: (r) => env.server.fetch(r), tokenProvider: async () => grants[ch].token_for_oauth_layer });
    await clients[ch].connect();
    const snap = await act(ch, "host_read", (...a) => clients[ch].call(...a))("get_portfolio_snapshot", { book: "book_north" });
    const cmp = await act(ch, "host_read", (...a) => clients[ch].call(...a))("compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" });
    await act(ch, "retry", (...a) => clients[ch].call(...a))("get_portfolio_snapshot", { book: "book_north" });
    raw[ch] = { snap, cmp };
    const s = snap.data, br = s.loans.scopes.find((x) => x.state === "breached");
    facts[ch] = { revision: s.revision, cutoff: s.cutoff, subtotal_usd: s.subtotal_usd, subtotal_denominator: `${s.coverage.holdings_assessed}/${s.coverage.holdings_total}`,
      breached_scope: br.scope, breached_hf: br.health_factor, breached_deficit_usd: br.deficit_usd, pnl_usd: s.flow.pnl_usd, linked_return_pct: s.flow.linked_return_pct, unsupported: s.unsupported.join(),
      evidence: s.provenance.map((p) => p.id).join(), "stress_scope_a_-15": cmp.data.b.scopes.find((x) => x.scope.includes("W1")).health_factor };
  }

  // 3. REST v2: the same scope-A inputs live in the #797 evidence fixture EX-104.
  const { S, store } = buildStore();
  const rest = await act("rest", "rest_read", () => routeV2(new Request("https://sandbox.invalid/v2/stress", {
    method: "POST", body: JSON.stringify({ position: S.position, shock_pct: "-15" }),
  }), { store, ctxFor: () => ({ auth: AUTH_A, quota: quotaCounter(), now: DIST_T0 + 2 * H }) }))();
  raw.rest = await rest.json();
  facts.rest = { "stress_scope_a_-15": raw.rest.health_factor.value };

  // 4. Offline packet, read by the isolated reader.
  const pk = buildPacket({ book: north, rev, positions: POSITIONS, valuation: VALUATION,
    returnPeriods: PERIODS, latest_revision: rev.revision, latest_checked_at: T0, now: T0 }, { export: "allowed", addresses: "denied" });
  const off = await act("offline_packet", "offline_calculation", async () => readPacket(JSON.stringify(pk.packet), { now: T0 + H }))();
  raw.offline_packet = pk.packet;
  const obr = off.recomputed.loans.find((l) => l.breached);
  const supported = pk.packet.holdings.filter((h) => h.supported).length;
  facts.offline_packet = { revision: off.revision, cutoff: off.as_of, subtotal_usd: off.recomputed.subtotal_usd, subtotal_denominator: `${supported}/${pk.packet.holdings.length}`,
    breached_scope: obr.scope, breached_hf: obr.health_factor, breached_deficit_usd: obr.deficit_usd, pnl_usd: off.recomputed.pnl_usd,
    linked_return_pct: off.recomputed.linked_return_pct,
    unsupported: off.recomputed.unsupported.join(), evidence: pk.packet.evidence_index.map((e) => e.id).join() };

  // 5. Hosted explanation: refused without the user's confirmation, then one confirmed run.
  const view = { book_id: "book_north", view_hash: hashOf({ r: rev.revision }), membership_version: 1, cutoff: T0, policy_revision: "pol-1", status: "complete" };
  const plan = A.compilePlan({ view, consent_version: 1, model: M20, scenario: "base", available: { trace: true, news_rights: true }, mode: "single", specialists: ["portfolio"] }).plan;
  const unconfirmed = planDecide("pro", "hosted_specialist_run", { flag: true, hosted_opt_in: false, reservation_ok: true });
  actions.push({ channel: "hosted_explanation", action: "unconfirmed_request", debit: false, refused: unconfirmed.reason });
  const scope = { member_id: "usr_a", book_id: "book_north", tariff_revision: "t5", rate_revision: PRICE_BOOK.revision, policy_version: "pol-1", membership_version: 1, current_membership_version: 1,
    quote_expires_at: T0 + 600_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: plan.plan_hash ?? "p" };
  // Explicit price acceptance (worker/lib/price-acceptance.js, #856-#861): the confirmed run reserves only what the
  // member accepted, so the fixture accepts exactly this quote. Without it the ledger refuses with price_not_accepted.
  scope.acceptance = { kind: "quote", ref: "fixture-quote-hosted", member_id: scope.member_id, book_id: scope.book_id, max_nano: String(scope.max_nano),
    rate_revision: scope.rate_revision, tariff_revision: scope.tariff_revision, plan_hash: plan.plan_hash, accepted_at: T0, expires_at: T0 + 600_000 };
  const ledgerFacts = { book_id: "book_north", cutoff: T0, loans: { "lend_fixture|W2|account": { hf: "0.8" } }, pnl: {}, prices: {}, exposure: {}, governance: {}, sources: {},
    coverage_statement: "Coverage: 3 of 4 holdings assessed; H-04 not supported.", abstentions: ["H-04 (chain not supported)"] };
  const runStore = O.emptyRunStore();
  const ctx = (o = {}) => ({ plan, quote_key: "q-hosted-1", scope, ledger, binding: mockBinding("0.8"), inputs: { pin: plan.tasks[0].pin, portfolio_measures: { hf: { "lend_fixture|W2|account": "0.8" } } },
    rights: { news: true }, ledgerFacts, current_view: { ...view, consent_version: 1 }, epoch: 1, currentEpoch: () => 1, deterministic: "Deterministic: scope W2 HF 0.8000 (breached).",
    now: T0, timeout_ms: 50, qualified_override: true, ...o });
  const confirmed = planDecide("pro", "hosted_specialist_run", { flag: true, hosted_opt_in: true, reservation_ok: true });
  const hosted = await act("hosted_explanation", "confirmed_run", () => O.runPlan(runStore, ctx()))();
  await act("hosted_explanation", "retry", () => O.runPlan(runStore, ctx()))();
  await act("hosted_explanation", "open", async () => hosted.narrative)();
  await act("hosted_explanation", "copy", async () => String(hosted.narrative))();
  const rejected = await act("hosted_explanation", "rejected_draft", () => O.runPlan(O.emptyRunStore(), ctx({ quote_key: "q-hosted-2", binding: mockBinding("1.16", "pooled") })))();
  raw.hosted_explanation = { narrative: hosted.narrative, verification: hosted.verification };
  const sup = hosted.verification.supported.find((c) => c.kind === "health_factor") ?? null;
  facts.hosted_explanation = { revision: plan.tasks[0].pin.view_hash === view.view_hash ? rev.revision : null, breached_hf: sup?.value ?? null };

  // Projection digests: distinct shapes, one digest each.
  for (const ch of CHANNELS) digests[ch] = hashOf(JSON.parse(JSON.stringify({ channel: ch, projection: raw[ch] ?? null }, (_, v) => (typeof v === "bigint" ? String(v) : v))));

  // Compare every fact to first party.
  const cases = [];
  for (const ch of CHANNELS.slice(1)) for (const f of FACTS) {
    const want = facts.first_party[f], got = facts[ch]?.[f];
    if (got === undefined || got === null) { cases.push({ channel: ch, fact: f, result: OMISSIONS[ch]?.[f] ? "omitted_by_policy" : "unexplained_omission", reason: OMISSIONS[ch]?.[f] ?? null }); continue; }
    const dw = dec(String(want)), dg = dec(String(got));
    const numeric = dw !== null && dg !== null;
    const same = numeric ? dw === dg : String(want) === String(got);
    cases.push({ channel: ch, fact: f, result: same ? (numeric && String(want) !== String(got) ? "equal_value_different_format" : "equal") : "mismatch", expected: want, observed: got,
      sign_ok: numeric ? (dw < 0n) === (dg < 0n) : null });
  }
  const restricted = Object.fromEntries(CHANNELS.map((ch) => [ch, RESTRICTED.test(JSON.stringify(raw[ch] ?? null, (_, v) => (typeof v === "bigint" ? String(v) : v)))]));

  // Mid-session: withdraw Claude's grant, replace a block (new revision).
  const backup = G.snapshotGrants(env.gs); // a grant backup taken before the withdrawal
  env.revoke(grants.host_claude.grant_id);
  const corrected = { ...rev, revision: "pr-north-3", cutoff: new Date(T0 + H).toISOString() };
  north.revisions.push(corrected);
  env.clock = T0 + 2 * H;
  env.ratingStore.publication.checked_at = env.clock;   // the source is confirmed again
  const after = {
    host_claude: await clients.host_claude.call("get_portfolio_snapshot", { book: "book_north" }),
    host_chatgpt: await clients.host_chatgpt.call("get_portfolio_snapshot", { book: "book_north" }),
    local_mcp: await clients.local_mcp.call("get_portfolio_snapshot", { book: "book_north" }),
    offline_packet: readPacket(JSON.stringify(pk.packet), { now: env.clock }),
  };
  const consent = env.grant({ host: hosts.host_chatgpt, scopes: ["portfolio:read"] });
  const correctedClient = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: (r) => env.server.fetch(r), tokenProvider: async () => consent.token_for_oauth_layer });
  await correctedClient.connect();
  const afterConsent = await act("host_chatgpt", "host_read", (...a) => correctedClient.call(...a))("get_portfolio_snapshot", { book: "book_north" });
  const midSession = {
    claude_after_withdrawal: after.host_claude.outcome,
    chatgpt_revision: after.host_chatgpt.data?.revision, local_revision: after.local_mcp.data?.revision,
    chatgpt_correction: after.host_chatgpt.data?.correction.status, local_correction: after.local_mcp.data?.correction.status,
    chatgpt_consented_revision: consent.preview.book_revisions.book_north, chatgpt_revision_after_consent: afterConsent.data?.revision,
    offline: { revision: after.offline_packet.revision, freshness: after.offline_packet.freshness, notice: after.offline_packet.notice },
    restricted_after: RESTRICTED.test(JSON.stringify([after.host_chatgpt, after.local_mcp, after.offline_packet, afterConsent])),
  };

  // Restore from the earlier backup: the revocation journal keeps the withdrawn host denied (S12 #800 gap 28).
  const tokenOf = (ch) => grants[ch].token_for_oauth_layer;
  const restored = G.restoreGrants(backup, { revocations: env.gs.revocations });
  const unjournaled = G.restoreGrants(backup, {});
  const restore = {
    backup_had_claude_active: backup.grants.find((g) => g.grant_id === grants.host_claude.grant_id)?.revoked_at === null,
    reapplied: restored.reapplied,
    claude_after_restore: G.grantFor(restored.store, tokenOf("host_claude"), { now: env.clock, tenants: env.tenants }).code ?? "allowed",
    chatgpt_after_restore: G.grantFor(restored.store, tokenOf("host_chatgpt"), { now: env.clock, tenants: env.tenants }).ok === true,
    without_journal: unjournaled.ok ? "restored" : unjournaled.code,
  };

  const billing_trace = ledger.journal.map((e) => ({ seq: e.seq, kind: e.kind, job: e.job_id, nano: String(e.nano ?? 0n) }));
  return {
    manifest, facts, digests, cases, restricted, actions, billing_trace, midSession, restore, captures: captures(), hosted, rejected, unconfirmed, confirmed,
    signoff: Object.fromEntries(CHANNELS.map((c) => [c, { reviewer: null, status: "pending", note: c.startsWith("host_") || c === "local_mcp" ? "mock coverage only; not live host compatibility" : null }])),
    gaps: ["REST reads the #797 evidence fixture EX-104, which holds the same scope-A inputs; one shared fixture is a follow-up.",
      "Hosted explanation restates only verified claims; every other fact is omitted by policy.",
      "Host profiles are mock MCP grants against the fixture server; no real ChatGPT or Claude account."],
  };
}
