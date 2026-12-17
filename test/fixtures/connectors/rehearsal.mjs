// Cross-channel rehearsal harness for #807 and #872 (synthetic, no network).
// ----------------------------------------------------------------------------
// One synthetic book, one allowed evidence manifest, seven channels. Each
// channel answers through its own code path and its own projection; the
// harness then normalizes every projection to the same fact keys and compares
// it with the first-party value. Nothing here is a live host, a live model or
// a live charge:
//
//   first_party         the portfolio revision as the app holds it
//   rest                /api/v2 over HTTP (#898's handler when present, else the fixture router)
//   host_chatgpt        MCP grant for a remote host profile, through the reference client
//   host_claude         same, second remote host profile
//   local_mcp           same server, the local reference-client profile (outbound HTTPS only)
//   offline_packet      exported file read by the isolated offline reader
//   hosted_explanation  MOCK hosted step on main's PayerLedger (main has no hosted orchestrator yet)
//
// Book North's scope W1 holds the same loan inputs as the EX-104 stress
// fixture (collateral 12500 × 0.8, debt 8000), so REST and the MCP stress tool
// can be compared with the first-party W1 health factor.
// ----------------------------------------------------------------------------
import { mcpEnv } from "../portfolio/mcp-env.mjs";
import { POSITIONS, VALUATION, T0 } from "../portfolio/book.mjs";
import { loadHandler, tenantOf, REV, SCHEMA } from "./resolver.mjs";
import { McpTestClient } from "../../../scripts/mcp-test-client.mjs";
import { readPacket } from "../../../scripts/offline-reader.mjs";
import { buildPacket } from "../../../worker/lib/offline-packet.js";
import * as G from "../../../worker/lib/mcp-grants.js";
import { MASKED } from "../../../worker/mcp/server.js";
import { PayerLedger } from "../../../worker/lib/usage-ledger.js";
import { PRICE_BOOK } from "../../../worker/lib/usage-pricebook.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";
import { dec } from "../../../worker/lib/loan-health.js";
import { goNoGo } from "../../../worker/lib/risk/surface-parity.js";

export const CHANNELS = ["first_party", "rest", "host_chatgpt", "host_claude", "local_mcp", "offline_packet", "hosted_explanation"];
export const FACTS = ["revision", "cutoff", "subtotal_usd", "subtotal_denominator", "breached_scope", "breached_hf", "breached_deficit_usd", "pnl_usd",
  "unsupported", "evidence", "w1_base_hf", "w1_stress_15_hf"];
// Restricted content: private notes, client name, wallet addresses (repeated-byte fixtures), grant tokens.
export const RESTRICTED = /advisor note|Fixture Client|0x(1111|2222|3333)[0-9a-f]{4}|mcp_[0-9a-f]{8}/i;

// Why a channel may omit a fact. A missing fact without an entry here is a discrepancy.
export const OMISSIONS = {
  rest: Object.fromEntries(["revision", "cutoff", "subtotal_usd", "subtotal_denominator", "breached_scope", "breached_hf", "breached_deficit_usd", "pnl_usd", "unsupported", "evidence"]
    .map((f) => [f, "REST v2 has no portfolio route (#797 scope); it answers the stress of the same W1 inputs (EX-104) only"])),
  offline_packet: { w1_stress_15_hf: "the packet carries the base revision only; scenarios are not exported" },
  hosted_explanation: Object.fromEntries(FACTS.filter((f) => !["revision", "breached_hf"].includes(f))
    .map((f) => [f, "the explanation restates verified claims only; every other number is shown from the deterministic result"])),
};
// Equal value, different text. Allowed only where a recorded rule says why.
export const FORMATS = {
  rest: { w1_base_hf: "REST v2 normalizes decimals (no trailing zeros)", w1_stress_15_hf: "same" },
  host_chatgpt: { w1_stress_15_hf: "stress_position returns the REST body unchanged" },
  host_claude: { w1_stress_15_hf: "same" },
  local_mcp: { w1_stress_15_hf: "same" },
  hosted_explanation: { breached_hf: "the explanation restates at its own precision; accepted by decimal equality" },
};
// A channel may relabel only through a recorded mapping.
const SCOPE_LABEL = { offline_packet: (s) => `${s}|account` };   // the packet labels account scopes without the |account suffix

const H = 3600_000;
const GRANT_SCOPES = ["portfolio:read", "models:compare", "flows:read", "claims:read", "rating:read", "evidence:read", "stress:run", "report:status"];
const W1 = "lend_fixture|W1|account";
const stressBody = (shock) => JSON.stringify({ book_id: REV.book_id, report_revision: REV.digest, scenarios: [{ id: "baseline", shock: "0" }, { id: "shock", shock }] });
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x));

/** Compare every channel's facts with the first-party facts. Pure, so a test can tamper with a copy. */
export function compare(facts) {
  const cases = [];
  for (const ch of CHANNELS.slice(1)) for (const f of FACTS) {
    const want = facts.first_party[f], got = facts[ch]?.[f];
    if (got === undefined || got === null) {
      const why = OMISSIONS[ch]?.[f] ?? null;
      cases.push({ channel: ch, fact: f, result: why ? "omitted_by_policy" : "unexplained_omission", reason: why });
      continue;
    }
    const dw = dec(String(want)), dg = dec(String(got));
    const numeric = dw !== null && dg !== null && /^-?\d/.test(String(want));
    const same = numeric ? dw === dg : String(want) === String(got);
    let result = same ? "equal" : "mismatch";
    if (same && numeric && String(want) !== String(got)) result = FORMATS[ch]?.[f] ? "equal_value_format_by_policy" : "unexplained_format";
    cases.push({ channel: ch, fact: f, result, expected: want, observed: got, sign_ok: numeric ? (dw < 0n) === (dg < 0n) : null, reason: FORMATS[ch]?.[f] ?? null });
  }
  const discrepancies = cases.filter((c) => ["mismatch", "unexplained_omission", "unexplained_format"].includes(c.result) || c.sign_ok === false);
  return { cases, discrepancy_count: discrepancies.length, discrepancies };
}

/**
 * MOCK hosted explanation on main's PayerLedger. Inference may start only
 * after the user's separate confirmation and a reserved hold; the mock model's
 * claims are checked against the deterministic facts, and only an accepted
 * output settles a charge. A replay of the same key never dispatches again.
 */
function hostedStep({ ledger, deterministic, now, quoted_at = now }) {
  const rate_revision = PRICE_BOOK.revision;
  return async function run(key, { confirmed, claims }) {
    if (confirmed !== true) return { status: "refused", reason: "separate_opt_in_required" };
    const scope = { member_id: "usr_a", book_id: "book_north", tariff_revision: "t5", rate_revision, policy_version: "pol-1", membership_version: 1, current_membership_version: 1,
      permission: true, quote_expires_at: quoted_at + 600_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: "plan_fixture" };
    const r = ledger.reserve({ key, scope, now });
    if (!r.ok) return { status: "refused", reason: r.code };
    if (r.replay) return { status: "replay", state: r.job.state, charge: { charged_nano: 0n } };
    ledger.allocate(key, [{ task: "explain", max_nano: 22_950_000n }]);
    const d = ledger.dispatch(key);
    if (!d.ok) return { status: "refused", reason: d.code };
    // The mock model "answers" with claims; verification is deterministic.
    const verified = claims.map((c) => ({ ...c, ok: c.scope === deterministic.breached_scope && dec(c.value) !== null && dec(c.value) === dec(deterministic.breached_hf) }));
    const accepted = verified.every((c) => c.ok);
    const narrative = accepted ? `Scope ${claims[0].scope} is breached at health factor ${claims[0].value} (mock explanation).` : null;
    const s = ledger.settle(key, { nano: 4_000_000n, accepted_digest: accepted ? hashOf({ narrative }) : null, rate_revision, callback_id: `cb_${key}` }, now);
    return { status: accepted ? "accepted" : "fallback", narrative, verified, charge: { charged_nano: s.charged_nano, released_nano: s.released_nano, reason: s.reason ?? null } };
  };
}

export async function rehearse() {
  const reports = new Map([["rpt_north_1", { book: "bk_ex104", tenant: "ten_fixture_a", status: "ready", version: REV.digest, contents: "advisor note: must never leave" }]]);
  const env = mcpEnv({ reports });
  const north = env.pstore.books.get("book_north");
  const rev = north.revisions[north.revisions.length - 1];
  const manifest = { book: "book_north", revision: rev.revision, cutoff: rev.cutoff, evidence: rev.provenance.map((p) => p.id), exclusions: rev.unsupported,
    stress_inputs: { book_id: REV.book_id, report_revision: REV.digest, cutoff: REV.cutoff } };
  const raw = {}, facts = {}, actions = [];
  const ledger = new PayerLedger({ payer_id: "pay_a", period: "2026-12", caps: { payer: 100_000_000n, members: { usr_a: 60_000_000n }, books: { book_north: 100_000_000n } }, policy_version: "pol-1", tariff_multiplier: 5n });
  const captures = () => ledger.journal.filter((e) => e.kind === "capture" && e.nano > 0n).length;
  const holds = () => ledger.journal.filter((e) => e.kind === "hold").length;
  const act = async (channel, action, fn) => { const c = captures(), h = holds(); const r = await fn(); actions.push({ channel, action, debit: captures() > c, hold: holds() > h }); return r; };

  // 1. First party.
  const base = north.scenarios.get("base").result.scopes, shocked = north.scenarios.get("ethx_-15").result.scopes;
  const br = rev.loans.scopes.find((s) => s.state === "breached");
  const { notes, client_name, addresses, ...webView } = rev;     // never rendered to a shared surface
  raw.first_party = webView;
  facts.first_party = { revision: rev.revision, cutoff: rev.cutoff, subtotal_usd: rev.subtotal_usd, subtotal_denominator: `${rev.coverage.holdings_assessed}/${rev.coverage.holdings_total}`,
    breached_scope: br.scope, breached_hf: br.health_factor, breached_deficit_usd: br.deficit_usd, pnl_usd: rev.flow.pnl_usd, unsupported: rev.unsupported.join(),
    evidence: manifest.evidence.join(), w1_base_hf: base.find((s) => s.scope === W1).health_factor, w1_stress_15_hf: shocked.find((s) => s.scope === W1).health_factor };
  await act("first_party", "open", async () => null);

  // 2. REST /api/v2 over HTTP.
  const H2 = await loadHandler();
  const restTenant = tenantOf({ id: "ten_fixture_a", books: ["bk_ex104"] });
  const restDeps = { tenant: async () => restTenant, store: env.store, now: () => env.clock };
  const restEnv = { RATINGS_V2_ENABLED: "true" };
  const rest = async (method, path, body) => {
    const res = await H2.handle(new Request(`https://api.invalid${path}`, { method, headers: { "content-type": "application/json", authorization: "Bearer dfs_sbx_fixture" }, body }), restEnv, restDeps);
    return { status: res.status, retry_after: res.headers.get("retry-after"), body: await res.json() };
  };
  const rs = await act("rest", "rest_read", () => rest("POST", "/api/v2/stress", stressBody("-0.15")));
  raw.rest = rs.body;
  facts.rest = { w1_base_hf: rs.body.scenarios[0].markets[0].health_factor, w1_stress_15_hf: rs.body.scenarios[1].markets[0].health_factor };

  // 3. MCP: two remote host profiles and the local profile.
  const hosts = { host_chatgpt: { id: "host_chatgpt", name: "ChatGPT", external: true }, host_claude: { id: "host_claude", name: "Claude", external: true },
    local_mcp: { id: "host_reference_client", name: "Reference client", external: true } };
  const grants = {}, clients = {}, mcpStress = {};
  for (const [ch, host] of Object.entries(hosts)) {
    grants[ch] = env.grant({ host, books: ["book_north", "bk_ex104"], scopes: GRANT_SCOPES });
    clients[ch] = new McpTestClient({ endpoint: "https://mcp.invalid/mcp", fetch: (r) => env.server.fetch(r), tokenProvider: async () => grants[ch].token_for_oauth_layer });
    await clients[ch].connect();
    const snap = await act(ch, "host_read", () => clients[ch].call("get_portfolio_snapshot", { book: "book_north" }));
    const cmp = await act(ch, "host_read", () => clients[ch].call("compare_risk_models", { book: "book_north", scenario_a: "base", scenario_b: "ethx_-15" }));
    const st = await act(ch, "host_read", () => clients[ch].call("stress_position", { book: "bk_ex104", report_revision: REV.digest, shock: "-0.15" }));
    await act(ch, "retry", () => clients[ch].call("get_portfolio_snapshot", { book: "book_north" }));
    raw[ch] = { snap: snap.data, cmp: cmp.data, stress: st.data };
    mcpStress[ch] = st.data;
    const s = snap.data, b = s.loans.scopes.find((x) => x.state === "breached");
    facts[ch] = { revision: s.revision, cutoff: s.cutoff, subtotal_usd: s.subtotal_usd, subtotal_denominator: `${s.coverage.holdings_assessed}/${s.coverage.holdings_total}`,
      breached_scope: b.scope, breached_hf: b.health_factor, breached_deficit_usd: b.deficit_usd, pnl_usd: s.flow.pnl_usd, unsupported: s.unsupported.join(),
      evidence: s.provenance.map((p) => p.id).join(), w1_base_hf: cmp.data.a.scopes.find((x) => x.scope === W1).health_factor,
      w1_stress_15_hf: st.data.scenarios[1].markets[0].health_factor };
  }

  // 4. Offline packet, read by the isolated reader.
  const pk = buildPacket({ book: north, rev, positions: POSITIONS, valuation: VALUATION, latest_revision: rev.revision, now: T0 }, { export: "allowed", addresses: "denied" });
  const off = await act("offline_packet", "offline_calculation", async () => readPacket(JSON.stringify(pk.packet), { now: T0 + H }));
  raw.offline_packet = pk.packet;
  const label = SCOPE_LABEL.offline_packet;
  const obr = off.recomputed.loans.find((l) => l.breached);
  facts.offline_packet = { revision: off.revision, cutoff: off.as_of, subtotal_usd: off.recomputed.subtotal_usd,
    subtotal_denominator: `${pk.packet.holdings.filter((h) => h.supported).length}/${pk.packet.holdings.length}`,
    breached_scope: label(obr.scope), breached_hf: obr.health_factor, breached_deficit_usd: obr.deficit_usd, pnl_usd: off.recomputed.pnl_usd,
    unsupported: off.recomputed.unsupported.join(), evidence: pk.packet.evidence_index.map((e) => e.id).join(),
    w1_base_hf: off.recomputed.loans.find((l) => label(l.scope) === W1)?.health_factor ?? null };

  // 5. Hosted explanation (mock): unconfirmed, confirmed, replay, open, copy, rejected draft, stale request.
  const run = hostedStep({ ledger, deterministic: facts.first_party, now: T0 });
  const unconfirmed = await act("hosted_explanation", "unconfirmed_request", () => run("q-hosted-1", { confirmed: false, claims: [] }));
  const hosted = await act("hosted_explanation", "confirmed_run", () => run("q-hosted-1", { confirmed: true, claims: [{ kind: "health_factor", scope: br.scope, value: "0.8" }] }));
  const replay = await act("hosted_explanation", "retry", () => run("q-hosted-1", { confirmed: true, claims: [{ kind: "health_factor", scope: br.scope, value: "0.8" }] }));
  await act("hosted_explanation", "open", async () => hosted.narrative);
  await act("hosted_explanation", "copy", async () => String(hosted.narrative));
  const rejected = await act("hosted_explanation", "rejected_draft", () => run("q-hosted-2", { confirmed: true, claims: [{ kind: "health_factor", scope: "pooled", value: "1.16" }] }));
  const stale = await act("hosted_explanation", "stale_request",
    () => hostedStep({ ledger, deterministic: facts.first_party, now: T0 + H, quoted_at: T0 })("q-hosted-3", { confirmed: true, claims: [] }));
  raw.hosted_explanation = { narrative: hosted.narrative };
  facts.hosted_explanation = { revision: hosted.status === "accepted" ? rev.revision : null, breached_hf: hosted.verified?.[0]?.value ?? null };

  // Distinct per-channel projections, one digest each.
  const digests = Object.fromEntries(CHANNELS.map((ch) => [ch, hashOf(JSON.parse(json({ channel: ch, projection: raw[ch] ?? null })))]));
  const parity = compare(facts);
  const restricted = Object.fromEntries(CHANNELS.map((ch) => [ch, RESTRICTED.test(json(raw[ch] ?? null))]));

  // 6. Rating parity (#807): REST and each MCP host on the same subjects, refusals included.
  const RATING_CASES = [
    { id: "approved", kind: "asset", subject: "sub_asset00001" },
    { id: "null_with_reason", kind: "protocol", subject: "sub_protocol01" },
    { id: "source_stalled", kind: "asset", subject: "sub_asset00004" },
    { id: "source_stalled_historical", kind: "asset", subject: "sub_asset00004", as_of: "2026-12-01T06:00:00Z" },
    { id: "no_data_rights", kind: "asset", subject: "sub_asset00003" },
    { id: "other_book", kind: "wallet", subject: "sub_wallet0002" },
    { id: "unknown_subject", kind: "asset", subject: "sub_asset09999" },
  ];
  const ratingCases = [];
  for (const c of RATING_CASES) {
    const r = await act("rest", "rest_read", () => rest("GET", `/api/v2/ratings/${c.kind}/${c.subject}${c.as_of ? `?as_of=${c.as_of}` : ""}`));
    for (const ch of Object.keys(hosts)) {
      const m = await act(ch, "host_read", () => clients[ch].call("get_rating", { kind: c.kind, subject: c.subject, ...(c.as_of ? { as_of: c.as_of } : {}) }));
      let result;
      if (r.status === 200) result = m.ok && json(m.data) === json(r.body) ? "equal" : "mismatch";
      else if (m.ok) result = "mismatch";
      else if (m.code === r.body.error) result = "equal_refusal";
      else if (m.code === "not_available" && MASKED.includes(r.body.error)) result = "masked_by_policy";
      else result = "mismatch";
      ratingCases.push({ case: c.id, channel: ch, result, rest: r.status === 200 ? { status: 200, revision: r.body.revision, value: r.body.rating.value, historical: r.body.historical } : { status: r.status, error: r.body.error, retry_after: r.retry_after },
        mcp: m.ok ? { revision: m.data.revision, value: m.data.rating.value, historical: m.data.historical } : { code: m.code } });
    }
  }
  // Parity manifest of the approved rating and the stress, per channel.
  const ratingOk = (await rest("GET", "/api/v2/ratings/asset/sub_asset00001")).body;
  const ratingManifest = (b) => ({ requested_version: b.revision, effective_input_hash: b.digest, issuer: b.schema, as_of: b.timing.observed_at, scope: b.subject,
    reasons: b.reasons, components: b.components, returned_value: b.rating.value, denominator: b.assessed_denominator, evidence: b.evidence });
  const stressManifest = (b) => ({ requested_version: b.report_revision, effective_input_hash: hashOf({ book: b.book_id, rev: b.report_revision, s: b.scenarios.map((s) => [s.id, s.shock]) }),
    issuer: b.schema, as_of: b.cutoff, scope: b.book_id, reasons: b.assumptions, excluded: b.scenarios.map((s) => s.excluded), returned_values: b.scenarios.map((s) => s.markets.map((m) => m.health_factor)) });
  const manifests = { rest: { rating: ratingManifest(ratingOk), stress: stressManifest(rs.body) } };
  for (const ch of Object.keys(hosts)) manifests[ch] = { rating: ratingManifest((await clients[ch].call("get_rating", { kind: "asset", subject: "sub_asset00001" })).data), stress: stressManifest(mcpStress[ch]) };
  const report = await clients.host_chatgpt.call("get_report_status", { report_id: "rpt_north_1" });

  // 7. Mid-session: back up the grants, withdraw Claude's grant, replace a block.
  const backup = G.snapshotGrants(env.gs);
  env.revoke(grants.host_claude.grant_id);
  const corrected = { ...rev, revision: "pr-north-3", cutoff: new Date(T0 + H).toISOString() };
  north.revisions.push(corrected);
  env.clock = T0 + 2 * H;
  const after = {
    host_claude: await clients.host_claude.call("get_portfolio_snapshot", { book: "book_north" }),
    host_chatgpt: await clients.host_chatgpt.call("get_portfolio_snapshot", { book: "book_north" }),
    local_mcp: await clients.local_mcp.call("get_portfolio_snapshot", { book: "book_north" }),
    offline_packet: readPacket(JSON.stringify(pk.packet), { now: env.clock }),
  };
  // Cold restore from the backup taken before the withdrawal.
  const noJournal = G.restoreGrants(backup, {});
  const restored = G.restoreGrants(backup, { revocations: env.gs.revocations });
  env.gs = restored.store;
  env.build();
  const afterRestore = {
    host_claude: await clients.host_claude.call("get_portfolio_snapshot", { book: "book_north" }),
    host_chatgpt: await clients.host_chatgpt.call("get_portfolio_snapshot", { book: "book_north" }),
  };
  const midSession = {
    claude_after_withdrawal: after.host_claude.outcome ?? "ok", chatgpt_revision: after.host_chatgpt.data?.revision, local_revision: after.local_mcp.data?.revision,
    chatgpt_correction: after.host_chatgpt.data?.correction ?? null,
    offline: { revision: after.offline_packet.revision, freshness: after.offline_packet.freshness, notice: after.offline_packet.notice },
    restricted_after: RESTRICTED.test(json([after.host_chatgpt, after.local_mcp, after.offline_packet])),
    restore_without_journal: noJournal.ok ? "restored" : noJournal.code, restore_reapplied: restored.reapplied,
    claude_after_restore: afterRestore.host_claude.outcome ?? "ok", chatgpt_after_restore: afterRestore.host_chatgpt.data?.revision ?? afterRestore.host_chatgpt.outcome,
  };

  const billing_trace = ledger.journal.map((e) => ({ seq: e.seq, kind: e.kind, job: e.job_id, nano: String(e.nano ?? 0n) }));
  const decision = goNoGo({ discrepancy_count: parity.discrepancy_count + ratingCases.filter((c) => c.result === "mismatch").length });
  return {
    resolver: H2.IMPL, manifest, facts, digests, ...parity, restricted, actions, billing_trace, captures: captures(), unconfirmed, hosted, replay, rejected, stale,
    ratingCases, manifests, report, midSession, decision,
    metrics: { discrepancy_count: decision.unexplained ?? 0, api_uptime: "not measured (needs the Cloudflare runtime)", fresh_result_availability: "not measured (needs the Cloudflare runtime)",
      recovery_time: "not measured (in-process restore only)", data_loss_window: "not measured (in-process restore only)" },
    signoff: Object.fromEntries(CHANNELS.map((c) => [c, { reviewer: null, status: "pending",
      note: c.startsWith("host_") || c === "local_mcp" ? "mock coverage only; not live host compatibility" : c === "hosted_explanation" ? "mock model on main's ledger; no hosted orchestrator on main" : null }])),
    gaps: [
      "REST v2 has no portfolio route; REST is compared on the W1 stress (EX-104 holds the same inputs). One shared fixture for both books is a follow-up.",
      "The hosted channel is a mock step on main's PayerLedger; main has no hosted orchestrator, so the real hosted path is untested here.",
      "Host profiles are mock MCP grants against the fixture server through the reference client; no real ChatGPT, Claude or desktop client was connected.",
      "Pro PDF preview, phone and desktop frames (#716) are not covered; uptime, fresh-result availability, recovery time and data-loss window need the Cloudflare runtime.",
    ],
    schema: SCHEMA,
  };
}
