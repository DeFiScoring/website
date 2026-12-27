// #872 one financial decision across app, hosted explanation, REST, two host profiles, local MCP and an offline file.
// Synthetic; mock hosted model; no live host. `--write` records the evidence JSON under docs/rehearsals/.
import { rehearse, CHANNELS, FACTS } from "./fixtures/portfolio/rehearsal.mjs";
import { writeFileSync } from "node:fs";
import { sharedChannelCases } from "./fixtures/portfolio/shared-channel-cases.mjs";
import { outageExportCases } from "./fixtures/portfolio/outage-export-cases.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d, (_, v) => (typeof v === "bigint" ? String(v) : v))}`); };
const r = await rehearse();

console.log("facts");
check("one allowed evidence manifest (book, revision, cutoff, evidence, exclusions)", r.manifest.revision === "pr-north-2" && r.manifest.evidence.length === 2 && r.manifest.exclusions.join() === "H-04", r.manifest);
check("seven channels, seven distinct projection digests", Object.keys(r.digests).length === 7 && new Set(Object.values(r.digests)).size === 7, r.digests);
check("no mismatch in value, sign or text on any fact", r.cases.every((c) => c.result !== "mismatch" && c.sign_ok !== false), r.cases.filter((c) => c.result === "mismatch"));
check("every omission is explained by a recorded policy", r.cases.every((c) => c.result !== "unexplained_omission"), r.cases.filter((c) => c.result === "unexplained_omission"));
for (const ch of ["host_chatgpt", "host_claude", "local_mcp", "offline_packet"]) {
  const mine = r.cases.filter((c) => c.channel === ch && c.result === "equal");
  check(`${ch}: exact equality on revision, cutoff, subtotal, denominator, breached loan, P&L, linked return, unsupported and evidence`, ["revision", "cutoff", "subtotal_usd", "subtotal_denominator", "breached_scope", "breached_hf", "breached_deficit_usd", "pnl_usd", "linked_return_pct", "unsupported", "evidence"].every((f) => mine.some((c) => c.fact === f)), r.cases.filter((c) => c.channel === ch && c.result !== "equal"));
}
check("REST, MCP and first party agree on the −15% stress of scope A (1.0625)", ["rest", "host_chatgpt", "host_claude", "local_mcp"].every((ch) => r.facts[ch]["stress_scope_a_-15"] === "1.0625") && r.facts.first_party["stress_scope_a_-15"] === "1.0625", null);
const fmt = r.cases.filter((c) => c.result === "equal_value_different_format");
check("hosted explanation restates the breached HF with equal value; the format difference is flagged for review", fmt.length === 1 && fmt[0].channel === "hosted_explanation" && fmt[0].observed === "0.8", fmt);
check("restricted fields absent from every channel", Object.values(r.restricted).every((x) => x === false), r.restricted);

console.log("billing");
check("an unconfirmed hosted request is refused before any hold", r.unconfirmed.allowed === false && r.unconfirmed.reason === "separate_opt_in_required", r.unconfirmed);
check("exactly one debit: the confirmed hosted run", r.captures === 1 && r.actions.filter((a) => a.debit).map((a) => a.action).join() === "confirmed_run", r.actions.filter((a) => a.debit));
for (const a of ["open", "copy", "host_read", "retry", "rest_read", "offline_calculation", "rejected_draft"]) {
  check(`${a}: no charge`, r.actions.filter((x) => x.action === a).every((x) => !x.debit) && r.actions.some((x) => x.action === a), r.actions.filter((x) => x.action === a));
}
check("rejected draft (pooled 1.16 claim) released its hold in full", r.rejected.status === "fallback"
  && r.rejected.charge.charged_nano === 0n && r.rejected.charge.released_nano === 22_950_000n
  && r.rejected.verification.critical.some((c) => c.critical === "pooled_loans"), r.rejected.charge);
check("billing trace is content-free (kind, job, amount only)", r.billing_trace.every((e) => Object.keys(e).sort().join() === "job,kind,nano,seq"), r.billing_trace[0]);

console.log("mid-session withdrawal and correction");
check("withdrawn Claude grant: the next read fails", r.midSession.claude_after_withdrawal === "revoked", r.midSession);
check("ChatGPT and local grants stay independent and show their original revision as superseded", r.midSession.chatgpt_revision === "pr-north-2"
  && r.midSession.local_revision === "pr-north-2" && r.midSession.chatgpt_correction === "superseded" && r.midSession.local_correction === "superseded", r.midSession);
check("fresh consent gives ChatGPT the corrected revision", r.midSession.chatgpt_consented_revision === "pr-north-3" && r.midSession.chatgpt_revision_after_consent === "pr-north-3", r.midSession);
check("offline file keeps its revision and states it lacks current status", r.midSession.offline.revision === "pr-north-2" && r.midSession.offline.freshness === "historical" && /not known offline/.test(r.midSession.offline.notice), r.midSession.offline);
check("restricted fields still absent after the change", r.midSession.restricted_after === false, null);
check("restore from a pre-withdrawal backup keeps the Claude grant revoked", r.restore.backup_had_claude_active && r.restore.reapplied === 1 && r.restore.claude_after_restore === "revoked", r.restore);
check("restore keeps the ChatGPT grant live", r.restore.chatgpt_after_restore === true, r.restore);
check("restore without the revocation journal is refused", r.restore.without_journal === "revocations_unavailable", r.restore);

console.log("sign-off");
check("one reviewer sign-off slot per channel, all pending; mock host coverage labelled", CHANNELS.every((c) => r.signoff[c].status === "pending") && r.signoff.host_claude.note.includes("not live host compatibility"), r.signoff);

console.log("\nshared #871 portfolio specimen");
const shared = await sharedChannelCases(check);

console.log("\nthe price source stops during an export (#742)");
await outageExportCases(check);

if (process.argv.includes("--write-shared") && !fail) {
  const target = new URL("../docs/rehearsals/2026-12-22-shared-cross-channel.json", import.meta.url);
  writeFileSync(target, JSON.stringify(shared, null, 2) + "\n");
  console.log("wrote docs/rehearsals/2026-12-22-shared-cross-channel.json");
}

if (process.argv.includes("--write")) {
  const out = { rehearsal: "#872", date: "2026-12-16", synthetic: true, manifest: r.manifest, channels: CHANNELS, facts: FACTS, digests: r.digests, cases: r.cases,
    billing_trace: r.billing_trace, actions: r.actions, mid_session: r.midSession, restricted_fields_found: r.restricted, signoff: r.signoff, compatibility_gaps: r.gaps };
  writeFileSync(new URL("../docs/rehearsals/2026-12-16-cross-channel.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
  console.log("wrote docs/rehearsals/2026-12-16-cross-channel.json");
}
console.log("\nUNRUN: live ChatGPT/Claude/desktop hosts, a live hosted model, reviewer sign-offs.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
