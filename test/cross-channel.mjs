// #807 / #872: one financial decision across the app, REST v2, two remote MCP host
// profiles, a local MCP profile, an offline file and a mock hosted explanation.
// Synthetic; no live host, no live model, no network. `--write` records the
// evidence JSON under docs/rehearsals/.
import { rehearse, compare, CHANNELS, FACTS, OMISSIONS, FORMATS } from "./fixtures/connectors/rehearsal.mjs";
import { writeFileSync } from "node:fs";

let pass = 0, fail = 0;
const j = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x));
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + j(d)?.slice(0, 600)}`); };
const r = await rehearse();
console.log(`REST handler: ${r.resolver}`);

console.log("facts (#872 criterion 1, #807 criterion 1)");
check("one allowed evidence manifest: book, revision, cutoff, evidence, exclusions, stress inputs",
  r.manifest.revision === "pr-north-2" && r.manifest.evidence.length === 2 && r.manifest.exclusions.join() === "H-04" && r.manifest.stress_inputs.book_id === "bk_ex104", r.manifest);
check("seven channels, seven distinct projection digests", CHANNELS.length === 7 && new Set(Object.values(r.digests)).size === 7, r.digests);
check("no mismatch in value, sign or text on any fact; discrepancy count 0", r.discrepancy_count === 0, r.discrepancies);
check("every omission names a recorded policy", r.cases.filter((c) => c.result === "omitted_by_policy").every((c) => OMISSIONS[c.channel]?.[c.fact] === c.reason), null);
check("every format difference names a recorded policy (no unreviewed change of meaning)",
  r.cases.filter((c) => c.result === "equal_value_format_by_policy").every((c) => FORMATS[c.channel]?.[c.fact] === c.reason), null);
for (const ch of ["host_chatgpt", "host_claude", "local_mcp"]) {
  check(`${ch}: exact text equality on all ${FACTS.length} facts`, FACTS.every((f) => r.cases.some((c) => c.channel === ch && c.fact === f && c.result === "equal")),
    r.cases.filter((c) => c.channel === ch && c.result !== "equal"));
}
check("offline packet: exact equality on every exported fact; only the stress is omitted",
  r.cases.filter((c) => c.channel === "offline_packet" && c.result !== "equal").map((c) => c.fact).join() === "w1_stress_15_hf", r.cases.filter((c) => c.channel === "offline_packet"));
check("baseline W1 health factor agrees on app, REST, hosts and offline (1.25)", ["first_party", "rest", "host_chatgpt", "host_claude", "local_mcp", "offline_packet"].every((ch) => r.facts[ch].w1_base_hf.startsWith("1.25")), null);
check("−15% W1 health factor agrees on app, REST and every MCP host (1.0625)", ["first_party", "rest", "host_chatgpt", "host_claude", "local_mcp"].every((ch) => r.facts[ch].w1_stress_15_hf === "1.0625"), null);
check("timestamps and revision identical where present (pr-north-2, 2026-12-16T10:00:00.000Z)",
  ["host_chatgpt", "host_claude", "local_mcp", "offline_packet"].every((ch) => r.facts[ch].revision === "pr-north-2" && r.facts[ch].cutoff === "2026-12-16T10:00:00.000Z"), null);
check("restricted fields (notes, client name, addresses, tokens) absent from every channel", Object.values(r.restricted).every((x) => x === false), r.restricted);

console.log("tamper detection");
const t1 = structuredClone(r.facts); t1.host_claude.breached_hf = "0.8100";
check("one altered host value is one discrepancy", compare(t1).discrepancy_count === 1 && compare(t1).discrepancies[0].fact === "breached_hf", compare(t1).discrepancies);
const t2 = structuredClone(r.facts); t2.offline_packet.pnl_usd = "-150.00";
check("a flipped sign is caught", compare(t2).discrepancies.some((c) => c.fact === "pnl_usd" && c.sign_ok === false), compare(t2).discrepancies);
const t3 = structuredClone(r.facts); delete t3.local_mcp.evidence;
check("an omission without a policy is a discrepancy", compare(t3).discrepancies.some((c) => c.result === "unexplained_omission" && c.fact === "evidence"), null);
const t4 = structuredClone(r.facts); t4.host_chatgpt.subtotal_usd = "18000";
check("a format change without a policy is a discrepancy", compare(t4).discrepancies.some((c) => c.result === "unexplained_format"), compare(t4).discrepancies);

console.log("ratings across REST and MCP (#807)");
const byCase = (id) => r.ratingCases.filter((c) => c.case === id);
check("no rating case mismatches on any host", r.ratingCases.every((c) => c.result !== "mismatch"), r.ratingCases.filter((c) => c.result === "mismatch"));
check("approved and null-with-reason ratings: MCP structured content equals the REST body exactly", ["approved", "null_with_reason"].every((id) => byCase(id).every((c) => c.result === "equal")), null);
check("a null rating stays null with its reason on every surface, never 0", byCase("null_with_reason").every((c) => c.rest.value === null && c.mcp.value === null), byCase("null_with_reason"));
check("source stall: live value suppressed on every surface (stale, retry 300 s on REST)", byCase("source_stalled").every((c) => c.result === "equal_refusal" && c.rest.retry_after === "300"), byCase("source_stalled"));
check("source stall: the historical read stays available and labelled historical", byCase("source_stalled_historical").every((c) => c.result === "equal" && c.rest.historical === true && c.mcp.historical === true), null);
check("refusals: REST gives the code; external hosts get one masked code (no existence oracle)",
  ["no_data_rights", "other_book", "unknown_subject"].every((id) => byCase(id).every((c) => c.result === "masked_by_policy" && c.mcp.code === "not_available")) && new Set(["no_data_rights", "other_book", "unknown_subject"].map((id) => byCase(id)[0].rest.error)).size === 3, null);
check("parity manifest (version, input hash, issuer, as-of, scope, reasons, values) identical on REST and every host",
  ["host_chatgpt", "host_claude", "local_mcp"].every((ch) => j(r.manifests[ch]) === j(r.manifests.rest)), r.manifests);
check("the report-only status tool returns id, status and version only", Object.keys(r.report.data).sort().join() === "report_id,status,version" && !/advisor note/.test(j(r.report)), r.report);

console.log("billing (#872 criterion 2)");
check("an unconfirmed hosted request is refused before any hold", r.unconfirmed.reason === "separate_opt_in_required" && r.actions.find((a) => a.action === "unconfirmed_request").hold === false, r.unconfirmed);
check("exactly one debit, and it is the confirmed hosted run", r.captures === 1 && r.actions.filter((a) => a.debit).map((a) => a.action).join() === "confirmed_run", r.actions.filter((a) => a.debit));
for (const a of ["open", "copy", "host_read", "retry", "rest_read", "offline_calculation", "rejected_draft", "stale_request"]) {
  check(`${a}: no charge`, r.actions.some((x) => x.action === a) && r.actions.filter((x) => x.action === a).every((x) => !x.debit), r.actions.filter((x) => x.action === a));
}
check("reads, retries and offline work take no hold either", r.actions.filter((a) => !["confirmed_run", "rejected_draft"].includes(a.action)).every((a) => !a.hold), r.actions.filter((a) => a.hold));
check("a retry of the confirmed run replays; it does not dispatch again", r.replay.status === "replay" && r.replay.state === "settled", r.replay);
check("a rejected draft (pooled 1.16 claim) releases its hold in full", r.rejected.status === "fallback" && r.rejected.charge.charged_nano === 0n && r.rejected.charge.reason === "no accepted output", r.rejected.charge);
check("a stale request (expired quote) is refused before any hold", r.stale.reason === "quote_expired", r.stale);
check("billing trace is content-free (seq, kind, job, amount)", r.billing_trace.length > 0 && r.billing_trace.every((e) => Object.keys(e).sort().join() === "job,kind,nano,seq"), r.billing_trace[0]);

console.log("mid-session withdrawal, correction and restore (#872 criterion 3, #807 criterion 2)");
check("withdrawn Claude grant: the next read fails as revoked", r.midSession.claude_after_withdrawal === "revoked", r.midSession);
check("ChatGPT and local grants stay independent and read the corrected revision", r.midSession.chatgpt_revision === "pr-north-3" && r.midSession.local_revision === "pr-north-3", r.midSession);
check("the offline file keeps its revision and states it lacks current status", r.midSession.offline.revision === "pr-north-2" && r.midSession.offline.freshness === "historical" && /not known offline/.test(r.midSession.offline.notice), r.midSession.offline);
check("restricted fields still absent after the change", r.midSession.restricted_after === false, null);
check("a restore without the revocation journal is refused", r.midSession.restore_without_journal === "revocations_unavailable", r.midSession);
check("after a cold restore from a pre-withdrawal backup, Claude stays denied and ChatGPT keeps working",
  r.midSession.restore_reapplied === 1 && r.midSession.claude_after_restore === "revoked" && r.midSession.chatgpt_after_restore === "pr-north-3", r.midSession);

console.log("decision and sign-off (#807 criterion 3, #872 criterion 4)");
check("no unexplained mismatch, so the decision waits on reviewer sign-off (not go)", r.decision.decision === "pending_signoff", r.decision);
check("discrepancy count is measured; uptime, freshness, recovery time and data-loss window are labelled unmeasured",
  r.metrics.discrepancy_count === 0 && ["api_uptime", "fresh_result_availability", "recovery_time", "data_loss_window"].every((k) => /^not measured/.test(r.metrics[k])), r.metrics);
check("one pending reviewer sign-off per channel; mock host coverage is labelled as not live compatibility",
  CHANNELS.every((c) => r.signoff[c].status === "pending" && r.signoff[c].reviewer === null) && ["host_chatgpt", "host_claude", "local_mcp"].every((c) => /not live host compatibility/.test(r.signoff[c].note)), r.signoff);

if (process.argv.includes("--write")) {
  const out = { rehearsal: "#807 #872", date: "2026-12-17", synthetic: true, rest_handler: r.resolver, manifest: r.manifest, channels: CHANNELS, facts: FACTS, digests: r.digests,
    cases: r.cases, rating_cases: r.ratingCases, parity_manifests: r.manifests, billing_trace: r.billing_trace, actions: r.actions, mid_session: r.midSession,
    restricted_fields_found: r.restricted, metrics: r.metrics, decision: r.decision, signoff: r.signoff, compatibility_gaps: r.gaps };
  writeFileSync(new URL("../docs/rehearsals/2026-12-17-cross-channel.json", import.meta.url), JSON.stringify(JSON.parse(j(out)), null, 2) + "\n");
  console.log("wrote docs/rehearsals/2026-12-17-cross-channel.json");
}
console.log("\nUNRUN: live ChatGPT, Claude and desktop hosts; a live hosted model; Pro PDF and phone/desktop frames; Cloudflare runtime metrics; reviewer sign-offs.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
