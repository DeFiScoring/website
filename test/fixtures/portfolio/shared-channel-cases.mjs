// Independent, fixed expectations over the shared #871 book. Adapters may
// rename a scope or format a decimal, but cannot substitute another value.
import { dec } from "../../../assets/js/pro/canon.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";
import { checkDesktopPortfolio } from "../../../scripts/mcp-desktop-integration.mjs";
import { readPacket } from "../../../scripts/offline-reader.mjs";
import { mcpEnv } from "./mcp-env.mjs";
import { hostConnections } from "./host-connections.mjs";
import { CHANNELS } from "./rehearsal.mjs";
import { hostedFixture, syntheticLedger } from "./shared-hosted-fixture.mjs";
import { A, B, fixture, offlineExport, specimen, stressRoute } from "./shared-rehearsal.mjs";

const BOOK = "book_north";
const HOSTS = {
  host_chatgpt: { id: "chatgpt", platform: "web" },
  host_claude: { id: "claude", platform: "desktop" },
  local_mcp: { id: "reference_client", platform: "desktop" },
};
const HANDLES = { [A]: "Main wallet", [B]: "Cold storage" };
const CUTOFF = "2026-12-01T00:00:00.000Z";
const DAY = 86_400_000;
const missingHolding = "p_a6c4934b6a420a51";

const policies = {
  hosted_explanation: {
    timestamp: "plan pin resolves to the cutoff in the manifest; there is no timestamp in the accepted claim",
    subtotal: "specialist was authorized to make a health-factor claim only",
    denominator: "the accepted claim has no debt input field",
    holdings_coverage: "debt and holdings counts are not structured claims",
    signed_buffer_b: "the specialist schema has no buffer claim",
    exclusions: "the verifier inserts an abstention as text",
    stress_a: "the hosted run is pinned to baseline",
    stress_b: "the hosted run is pinned to baseline",
    member_gave: "this run has no flow specialist",
  },
  rest: {
    subtotal: "POST /v2/stress serves a position, not a portfolio total",
    holdings_coverage: "position stress has no portfolio denominator",
    signed_buffer_b: "position stress exposes a ratio and its inputs, not the signed buffer",
    member_gave: "position stress has no wallet-flow projection",
  },
  offline_packet: {
    stress_a: "packet/2 replays the baseline rather than scenario variants",
    stress_b: "packet/2 replays the baseline rather than scenario variants",
    member_gave: "packet/2 replays valuation flows rather than individual trades",
  },
};

const scope = (rows, id) => rows.find((r) => r.scope === id);
const reportScope = (output, scenario, id) => output.scenarios.find((s) => s.id === scenario).markets.find((r) => r.account === HANDLES[id]);
const signed = (row) => row.deficit_usd != null ? "-" + row.deficit_usd : row.buffer_usd;
const subset = (rows) => rows.filter((row) => row.supported === true).length + "/" + rows.length;
const splitCoverage = (r) => [r.holdings_assessed, r.holdings_total].join("/");
const monetary = new Set(["subtotal", "denominator", "signed_buffer_b", "hf_b", "stress_a", "stress_b", "member_gave"]);
const safe = (value) => {
  const text = JSON.stringify(value);
  return !/0x[\da-f]{40}|mcp_[\da-f]{8}|restricted-client-marker|grant_secret_01|0\.0029025|Private: consider topping up/i.test(text);
};
const receipt = (view) => view.revision.evidence.find((row) => row.id.startsWith("ev_market_"));

export async function sharedChannelCases(check) {
  const { fixture_digest, ...input } = fixture;
  check("shared specimen uses the frozen #871 input", hashOf(input) === fixture_digest);
  // The standalone suite has no outbound service even if an adapter stops
  // supplying its injected transport.
  const priorFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network disabled in #872"); };
  try { return await run(check, fixture_digest); }
  finally { globalThis.fetch = priorFetch; }
}

async function run(check, fixture_digest) {
  const { CUT, mixed, mixedRefusal, original, corrected } = specimen();
  const ledger = syntheticLedger(original.view.book_id);
  const charges = ledger.journal;
  const actions = [];
  const act = async (channel, action, fn) => {
    const offset = ledger.journal.length;
    const result = await fn();
    const entries = ledger.journal.slice(offset);
    actions.push({ channel, action, entries: entries.length,
      positive_debits: entries.filter((row) => row.kind === "capture" && row.nano > 0n).length });
    return result;
  };
  const pre = receipt(original);
  const old = original.revision.revision_id, next = corrected.revision.revision_id;
  const evidence = original.revision.evidence.map((e) => e.id);
  check("the allowed evidence manifest matches every sealed observation receipt", original.view.partitions.every((p) => {
    const id = "ev_" + p.kind + "_" + hashOf({ k: p.kind, key: p.key }).slice(7, 19);
    return original.revision.evidence.some((ref) => ref.id === id && ref.digest === p.input_hash
      && ref.observed_at === new Date(p.observed_at).toISOString());
  }) && evidence.length === original.view.partitions.length);
  // Compare against fixed fixture expectations, including the allowed
  // evidence subset for REST and the debt denominator where the wire has it.
  const truth = {
    timestamp: CUTOFF, revision: old, subtotal: "45885.00", holdings_coverage: "14/15",
    denominator: "2000", hf_b: "0.8000", signed_buffer_b: "-400.00", exclusions: [missingHolding],
    stress_a: "1.0625", stress_b: "0.6800", evidence, member_gave: "200",
  };
  const raw = {}, facts = {};
  const add = (channel, body, measures) => { raw[channel] = body; facts[channel] = measures; };

  const report = await act("first_party", "open", () => original.report);
  const holdings = report.positions.filter((row) => row.kind !== "debt");
  add("first_party", report, {
    timestamp: report.cutoff, revision: report.revision_id,
    subtotal: dec.sum(holdings.flatMap((r) => r.value ? [r.value.value] : [])),
    holdings_coverage: holdings.filter((row) => row.status === "assessed").length + "/" + holdings.length,
    denominator: report.positions.find((r) => r.kind === "debt" && r.account === HANDLES[B])?.value.value
      ?? report.account_subtotals.find((r) => r.account === HANDLES[B]).debt.value,
    hf_b: reportScope(report, "baseline", B).health_factor_display,
    signed_buffer_b: reportScope(report, "baseline", B).buffer.value, exclusions: report.exclusions.map((r) => r.position_id),
    stress_a: reportScope(report, "shock_15_a", A).health_factor_display,
    stress_b: reportScope(report, "shock_15_all", B).health_factor_display,
    evidence: original.revision.evidence.map((e) => e.id), member_gave: report.flows.economic[0].gave.amount,
  });
  check("first-party report keeps its full digest, positions denominator and venue legs in their own fields",
    report.revision_digest === original.revision.digest && report.coverage.label === "16 of 17 assessed" && report.currency === "USD"
    && report.positions.find((row) => row.id === missingHolding)?.reason === "excluded_by_owner"
    && report.positions.find((row) => row.id === missingHolding)?.value === null
    && report.flows.economic[0].venue_detail.note === "venue activity, not member volume"
    && dec.cmp(report.flows.economic[0].venue_detail.pool_leg_inputs_total, "399.50") === 0);

  const rest = stressRoute(original);
  const readRest = (id, now, asOf) => act("rest", "read", () => rest.stress(id, now, asOf));
  const restA = await readRest(A, CUT), restB = await readRest(B, CUT);
  check("REST accepts both fixture positions and carries matching evidence times, units and shock assumptions",
    [restA, restB].every(({ status, body }) => status === 200 && body.revision === old
      && body.timing.captured_at === pre.observed_at && body.timing.block === 21000000 && body.health_factor.scale === "ratio"
      && body.shock.pct === "-15" && body.evidence.digest === pre.digest && body.parity.match === null)
    && restA.body.evidence.id === `${pre.id}_${pre.digest.slice(7, 19)}_W1`
    && restB.body.evidence.id === `${pre.id}_${pre.digest.slice(7, 19)}_W2`
    && restA.body.inputs.debt_usd === "8000" && restB.body.inputs.liquidation_threshold === "0.80");
  add("rest", [restA.body, restB.body], {
    timestamp: restB.body.timing.as_of, revision: restB.body.revision, denominator: restB.body.inputs.debt_usd,
    hf_b: restB.body.baseline.value, exclusions: restB.body.excluded,
    stress_a: restA.body.health_factor.value, stress_b: restB.body.health_factor.value,
    evidence: [restB.body.evidence.id.split("_").slice(0, 3).join("_")],
  });

  const env = mcpEnv();
  env.clock = CUT;
  env.confirm();
  const book = env.pstore.books.get(BOOK);
  book.revisions = [original.snapshot];
  for (const id of evidence) env.pstore.sharedSources.add(id);
  const sessions = {};
  const connect = async (channel) => {
    const { id, platform } = HOSTS[channel];
    const connection = hostConnections({ env, platform, ...(id === "reference_client" ? {
      hosts: { [id]: { id: "host_reference_client", name: "Desktop reference client", external: true } },
    } : {}) });
    const proposed = await connection.begin(id, "portfolio");
    const approved = await connection.approve(id);
    const card = connection.card(id, "portfolio");
    const session = connection.inspect(id);
    check(`${channel} negotiates fixture OAuth on its consented revision`,
      approved.ok && proposed.preview?.revision === book.revisions.at(-1).revision && session?.revision === proposed.preview.revision
      && session?.protocol === card.protocol && card.host_verified === false && proposed.preview.hosted_inference_tokens === 0,
      { approved: approved.code, proposed: proposed.code });
    if (!session) throw new Error(`${channel}: synthetic connection was unavailable`);
    return { call: (tool, args) => connection.read(id, tool, args), revoke: () => connection.disconnect(id) };
  };
  const host = (channel, client, tool, args = {}) => act(channel, "read", () => client.call(tool, { book: BOOK, ...args }));
  const read = (ch, c) => host(ch, c, "get_portfolio_snapshot");
  for (const ch of Object.keys(HOSTS)) {
    const client = await connect(ch);
    sessions[ch] = client;
    let snapshot, models, flows;
    if (ch === "local_mcp") {
      ({ snapshot, models, flows } = await act(ch, "read", () => checkDesktopPortfolio({ call: client.call, book: BOOK,
        baseline: "base", scenario: "shock_15_a" })));
    } else {
      ({ data: snapshot } = await read(ch, client));
      ({ data: models } = await host(ch, client, "compare_risk_models", { scenario_a: "base", scenario_b: "shock_15_a" }));
      const restricted = await host(ch, client, "get_trade_flows");
      check(`${ch} cannot ask for individual trades under this grant`, !restricted.ok && !restricted.data);
    }
    const retry = await read(ch, client);
    check(`${ch} preserves units, scope, revision and retry output`, snapshot?.status === "ok"
      && snapshot.loans.cross_scope_health_factor === "suppressed" && models.incompatibilities.length === 0
      && scope(models.b.scopes, B).health_factor === "0.8000" && models.revision === old && (!flows || flows.revision === old)
      && snapshot.flow.pnl_usd === "-115.00" && snapshot.flow.linked_return_pct === "-0.3117"
      && snapshot.holdings.find((row) => row.id === missingHolding)?.value_usd === null
      && retry.data?.revision === old);
    add(ch, { snapshot, models, ...(flows ? { flows } : {}) }, {
      timestamp: snapshot.cutoff, revision: snapshot.revision, subtotal: snapshot.subtotal_usd,
      holdings_coverage: splitCoverage(snapshot.coverage), hf_b: scope(snapshot.loans.scopes, B).health_factor,
      signed_buffer_b: signed(scope(snapshot.loans.scopes, B)), stress_a: scope(models.b.scopes, A).health_factor,
      exclusions: snapshot.unsupported, evidence: snapshot.provenance.map((p) => p.id),
      member_gave: flows?.items.find((row) => row.alias === "W1" && row.class === "economic" && row.asset === "ast_usdc")?.amount,
    });
  }

  const file = await act("offline_packet", "export", () => offlineExport(book, original, CUT));
  if (!file.ok) throw new Error(`shared offline export refused: ${file.code}`);
  const loaded = await act("offline_packet", "offline_calculation", () => readPacket(file.file.text, { now: CUT }));
  const { packet } = file;
  check("authorized offline file independently reproduces signed P&L, linked return and loan facts",
    file.ok && loaded.matches_published && loaded.recomputed.pnl_usd === "-115.00"
    && loaded.recomputed.linked_return_pct === "-0.3117" && packet.units.money.startsWith("USD")
    && packet.holdings.find((row) => row.id === missingHolding)?.value_usd === null);
  add("offline_packet", { packet, result: loaded.recomputed }, {
    timestamp: loaded.as_of, revision: loaded.revision, subtotal: loaded.recomputed.subtotal_usd,
    holdings_coverage: subset(packet.holdings), denominator: packet.loan_inputs.find((x) => x.scope === B && x.side === "debt").value_usd,
    hf_b: scope(loaded.recomputed.loans, B).health_factor, signed_buffer_b: signed(scope(loaded.recomputed.loans, B)),
    exclusions: loaded.recomputed.unsupported, evidence: packet.evidence_index.map((row) => row.id),
  });

  const workflow = hostedFixture({ view: original.view, ledger, accountScope: B,
    hf: scope(original.snapshot.loans.scopes, B).health_factor, coverage: "Coverage: 14 of 15 holdings assessed.",
    exclusions: [missingHolding], evidence: [pre], deterministic: "Cold storage HF 0.8000. Portfolio health factor is not defined." });
  const unconfirmed = await act("hosted_explanation", "unconfirmed", async () => workflow.decide(false));
  check("unconfirmed hosted run is denied before dispatch", !unconfirmed.allowed && workflow.binding.calls === 0);
  const confirmed = await act("hosted_explanation", "confirmed_run", () => workflow.decide(true).allowed ? workflow.run() : null);
  if (confirmed?.status !== "complete") throw new Error(`shared hosted claim refused: ${confirmed?.reason ?? confirmed?.status}`);
  const accepted = confirmed.verification.supported[0];
  check("verified hosted claim names only the breached scope and keeps deterministic coverage",
    accepted.subject === B && confirmed.verification.inserted.includes("Coverage: 14 of 15 holdings assessed.")
    && confirmed.status === "complete" && workflow.binding.calls === 1);
  const cited = confirmed.records.find((row) => row.task === "portfolio")?.source_refs;
  add("hosted_explanation", { pin: workflow.plan.tasks[0].pin, verification: confirmed.verification, cited }, {
    revision: workflow.plan.tasks[0].pin.view_hash === original.view.view_hash ? old : null, hf_b: accepted.value,
    evidence: cited,
  });
  await act("hosted_explanation", "open", () => confirmed.verification);
  await act("hosted_explanation", "copy", () => JSON.stringify(confirmed.verification.supported));
  const repeat = await act("hosted_explanation", "retry", () => workflow.run());
  const rejected = await act("hosted_explanation", "rejected_draft", () => workflow.reject());
  check("retry reuses the settled receipt and the pooled draft is rejected without a debit",
    repeat.resumed && workflow.binding.calls === 1 && rejected.status === "fallback" && rejected.charge.charged_nano === 0n);

  const cases = [];
  for (const ch of CHANNELS) {
    const omit = HOSTS[ch] ? { denominator: "MCP loan scopes carry ratio and buffer but no raw debt input",
      stress_b: "the shared MCP model comparison is scoped to W1; scope B stays at baseline",
      ...(ch === "local_mcp" ? {} : { member_gave: "this remote host consent omits flows:read" }) } : policies[ch];
    for (const [key, want] of Object.entries(truth)) {
      const got = facts[ch][key];
      const reason = omit?.[key];
      const expected = ["rest", "hosted_explanation"].includes(ch) && key === "evidence" ? [pre.id] : want;
      const passed = reason ? got === undefined
        : monetary.has(key) ? got != null && dec.cmp(got, expected) === 0
        : JSON.stringify(got) === JSON.stringify(expected);
      check(`${ch} / ${key}`, passed, { expected, observed: got, reason });
      cases.push({ channel: ch, fact: key, outcome: passed ? (reason ? "omitted_by_policy" : "match") : "mismatch",
        ...(reason ? { reason } : { expected, observed: got ?? null }) });
    }
  }

  // Reorg: retain the old bytes, replace the live observation, and withdraw
  // just one grant. Corrections never extend a prior recipient's permission.
  check("mixed branches are refused before any projection", mixed.status === "rejected" && mixedRefusal === "mixed_branch_inputs");
  check("replacement changes evidence and position, not the membership or cutoff",
    corrected.view.supersedes === original.view.view_hash && corrected.view.cutoff === CUT && next !== old
    && corrected.revision.parent_revision === original.revision.digest && corrected.view.snapshot_hash === original.view.snapshot_hash
    && receipt(corrected).digest !== pre.digest && reportScope(corrected.report, "baseline", B).health_factor_display === "1.0400"
    && reportScope(corrected.report, "baseline", B).buffer.display === "80.00 USD");

  env.clock = CUT + 1000;
  env.confirm();
  sessions.host_claude.revoke();
  book.revisions.push(corrected.snapshot);
  rest.install(corrected, env.clock);
  const withdrawal = await read("host_claude", sessions.host_claude);
  const pinned = await Promise.all(["host_chatgpt", "local_mcp"].map(async (c) => [c, await read(c, sessions[c])]));
  const newClient = await connect("host_chatgpt");
  const fresh = await read("host_chatgpt", newClient);
  const api = await readRest(B, env.clock);
  const historic = await readRest(B, env.clock, CUT);
  const stale = await act("hosted_explanation", "stale_request", () => workflow.run({
    current_view: { ...corrected.view, consent_version: 1 }, now: env.clock,
  }));
  const offline = await act("offline_packet", "old_copy", () => readPacket(file.file.text, { now: env.clock }));
  const blockedExport = await act("offline_packet", "denied_export", () => offlineExport(book, corrected, env.clock, { permitted: false }));
  check("withdrawing one grant leaves both unrelated grants pinned to the superseded revision",
    withdrawal.outcome === "revoked" && !withdrawal.data && pinned.every(([, r]) => r.data?.revision === old
      && r.data?.correction.status === "superseded" && r.data?.loans.breached.includes(B)));
  check("fresh consent and REST show the correction; historical REST preserves its own evidence",
    fresh.data?.revision === next && fresh.data?.correction.status === "current" && fresh.data.loans.breached.length === 0
    && fresh.data.subtotal_usd === "46485.00" && api.body.revision === next && dec.cmp(api.body.baseline.value, "1.0400") === 0
    && api.body.evidence.digest === receipt(corrected).digest && historic.body.revision === old
    && historic.body.evidence.digest === pre.digest && dec.cmp(historic.body.baseline.value, "0.8000") === 0,
    { current_rest: api.body.baseline, historic_rest: historic.body.baseline, consented_revision: fresh.data?.revision });
  check("stale request halts before a model invocation or ledger write",
    stale.reason === "plan_invalid" && workflow.binding.calls === 1
    && actions.find((x) => x.action === "stale_request").entries === 0);
  check("old offline copy has no current status and new export checks current source rights",
    offline.revision === old && offline.freshness === "historical" && /not known offline/i.test(offline.notice)
    && blockedExport.code === "source_restricted");

  env.clock = CUT + 8 * DAY;
  env.confirm();
  const aged = await read("local_mcp", sessions.local_mcp);
  const agedRest = await readRest(B, env.clock);
  check("aged MCP snapshot gives a typed stale result without holdings", aged.data?.status === "stale_evidence" && !aged.data.holdings);
  check("REST with stale publication authority returns no position or evidence", agedRest.status === 503
    && agedRest.body.error?.code === "stale" && !agedRest.body.inputs && !agedRest.body.evidence, agedRest);
  check("private data is absent across all raw and corrected projections",
    safe([raw, withdrawal, pinned, fresh, api, historic, stale, offline, blockedExport, aged, agedRest, corrected.report]));
  const billing_trace = charges.map(({ seq, kind, nano }) => ({ seq, kind, nano: String(nano ?? 0n) }));
  check("one positive debit follows confirmation; all other actions leave the charge history unchanged",
    actions.filter((a) => a.positive_debits).map((a) => a.action).join() === "confirmed_run"
    && billing_trace.filter((e) => e.kind === "capture" && BigInt(e.nano) > 0n).length === 1
    && actions.filter((a) => !["confirmed_run", "rejected_draft"].includes(a.action)).every((a) => a.entries === 0));

  const manifest = { fixture_digest, revision: old, revision_digest: original.revision.digest, view: original.view.view_hash, cutoff: CUTOFF,
    allowed_evidence: original.revision.evidence, exclusions: [missingHolding], observation_block: 21000000 };
  const digests = Object.fromEntries(CHANNELS.map((channel) => [channel,
    hashOf({ channel, purpose: "synthetic_personal_review", manifest: hashOf(manifest), output: raw[channel] })]));
  check("projection digests bind all seven outputs to a common allowed manifest", new Set(Object.values(digests)).size === 7);
  return { issue: 872, synthetic: true, manifest, digests, cases, actions, billing_trace, correction: {
    previous: old, revision: next, revision_digest: corrected.revision.digest, supersedes_view: original.view.view_hash, replacement_view: corrected.view.view_hash,
    replacement_evidence: receipt(corrected), replacement_hf_b: "1.0400", replacement_buffer_usd: "80.00",
    withdrawn: withdrawal.outcome, pinned: Object.fromEntries(pinned.map(([ch, r]) => [ch, r.data?.correction.status])),
    new_consent: fresh.data?.revision, rest: api.body.revision, historic_rest: historic.body.revision,
    stale_hosted: stale.reason, offline: { revision: offline.revision, notice: offline.notice },
    aged_mcp: aged.data?.status, aged_rest: { http: agedRest.status, code: agedRest.body.error?.code },
  }, signoff: Object.fromEntries(CHANNELS.map((ch) => [ch, { status: "pending", reviewer: null, enabled: false }])),
  gaps: ["MCP hosts and the local reference are simulated; no live host compatibility or reviewer sign-off",
    "REST compares per-position stress on fixture records; it has no full portfolio route",
    "Hosted claim and settlement are simulated; the run has no live inference or payment",
    "Offline files cannot learn current status; the packet omits scenario and individual trade data"] };
}
