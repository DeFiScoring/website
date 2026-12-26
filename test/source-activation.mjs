// Source activation packet and gate (#195, #712, #785–#787, #793). Offline, synthetic.
// Packet: docs/decisions/source-activation-packet.json. Cross-checks against the
// PR #884 decision records run when those files exist and are skipped (not
// counted) otherwise.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/source-activation.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as SA from "../worker/lib/source-activation.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
const maybe = (rel) => (fs.existsSync(path.join(root, rel)) ? read(rel) : null);
const packet = read("docs/decisions/source-activation-packet.json");
const register = read("docs/data-contracts/source-licences.json");
let pass = 0, fail = 0, skipped = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)?.slice(0, 500)); }
}
const skip = (name, why) => { skipped++; console.log(`SKIP  ${name} (${why})`); };
const NOW = Date.parse("2026-12-16T12:00:00Z");
const ANSWERED = Date.parse("2026-12-24T00:00:00Z"); // after the packet's own answers of 2026-12-23

// ── packet shape (tasks 1, 2, 20) ──
check("packet: activation none, schema source-activation-packet/1", packet.schema === "source-activation-packet/1" && packet.activation === "none");
check("packet: 13 owner decisions with question, options, issue to record on and evidence", packet.decisions.length === 13 && packet.decisions.every((d) => d.question && d.options?.length >= 2 && d.record_on && d.evidence_needed?.length));
const D = Object.fromEntries(packet.decisions.map((d) => [d.id.slice(0, 3), d]));
check("packet: D01 is the recorded #195 deferral of 2026-12-15", /defer/.test(D.D01.current) && D.D01.decided_on === "2026-12-15");
check("packet: D05 and D11 are open; the other ten answers are dated 2026-12-23", packet.decisions.filter((d) => !d.decided_on).map((d) => d.id.slice(0, 3)).join() === "D05,D11"
  && packet.decisions.filter((d) => d.decided_on === "2026-12-23").length === 10);
check("packet: a decided entry states its answer and effect; an open one claims no effect", packet.decisions.every((d) => (d.decided_on ? !!d.current && ["permits", "withholds"].includes(d.effect) : d.effect === null)));
check("packet: a deferral, a zero ceiling, refused proofs, no cohort and no deployment are recorded as withholding", ["D01", "D08", "D10", "D12", "D13"].every((k) => D[k].effect === "withholds"));
check("packet: the finality rule covers Ethereum only, and test access covers Sepolia only", D.D07.networks.join() === "ethereum" && D.D06.networks.join() === "sepolia");
const open = SA.openDecisions(packet);
check("packet: open decisions group by the issue that records them", JSON.stringify(open) === JSON.stringify({ 712: ["D11-live-ingest-switch"], 786: ["D05-gateway-gates"] }), open);
check("packet: exactly 25 distinct networks; Ethereum candidate-only, the other 24 blocked", packet.networks.length === 25 && new Set(packet.networks.map((n) => n.slug)).size === 25
  && packet.networks.filter((n) => n.decision === "candidate-only").map((n) => n.slug).join() === "ethereum" && packet.networks.filter((n) => n.decision === "blocked").length === 24);
check("packet: every network lists the evidence to admit it, each item defined in the glossary", packet.networks.every((n) => n.evidence_to_admit.length >= 8 && n.evidence_to_admit.every((e) => packet.evidence_glossary[e])));
check("packet: a blocked network needs a Cloudflare-native source before anything else", packet.networks.filter((n) => n.decision === "blocked").every((n) => n.evidence_to_admit[0] === "cloudflare_native_source_approval"));
const adm = maybe("docs/decisions/cloudflare-network-admission.json");
if (adm) check("packet ↔ #884 admission record: same 25 slugs, decisions and reasons", JSON.stringify(adm.production.map((n) => [n.slug, n.decision, n.reason])) === JSON.stringify(packet.networks.map((n) => [n.slug, n.decision, n.reason])));
else skip("packet ↔ #884 admission record", "docs/decisions/cloudflare-network-admission.json not in this checkout");

// ── reachability vs permission (task 3) ──
check("packet: one source row per register licence, with the register's state and class", packet.sources.length === register.licences.length
  && packet.sources.every((s) => { const l = register.licences.find((x) => x.licence_id === s.licence_id); return l && l.state === s.permission.licence_state && l.redistribution === s.permission.redistribution; }));
check("packet: reachability, permission and activation are separate fields; no source is permitted or activated today",
  packet.sources.every((s) => s.reachability && s.permission && s.activation && s.permission.channels_permitted_today.length === 0 && s.activation.allowed === false));

const gates = (status = "pass", over = {}) => packet.gateway_packet.map((g) => ({ id: g.id, status: over[g.id] ?? status, reviewer: "role:owner", reviewed_on: "2026-12-10", expires_on: "2027-06-30" }));
const synth = { schema: "source-licences/1", licences: [
  { licence_id: "lic-fx-api", source: "fx", state: "active", redistribution: "api", effective: "2026-01-01", expires: "2027-12-31", decision_ref: "dec_fixture01", reviewer: "role:owner", upstreams: ["fx"] },
  { licence_id: "lic-fx-review", source: "fx2", state: "under_review", redistribution: "none", upstreams: ["fx2"] },
] };
const decided = { decisions: packet.decisions.map((d) => ({ ...d, decided_on: "2026-12-16", effect: "permits" })) };
const base = { register: synth, licence_id: "lic-fx-api", admission: { decision: "admitted", slug: "ethereum" }, gates: gates(), packet: decided };
for (const reach of ["reachable", "unreachable", "unverified"]) {
  const r = SA.evaluateSource({ ...base, reachability: { status: reach } }, { use: "institutional_api", now: NOW });
  check(`gate: with every condition met, permission and activation are the same whether the source is ${reach}`, r.permission.permitted && r.activation.allowed && r.reachability === reach, r);
}
const reachableOnly = SA.evaluateSource({ ...base, licence_id: "lic-fx-review", reachability: { status: "reachable" } }, { use: "public_rating", now: NOW });
check("gate: a reachable source under review is not permitted and cannot activate", !reachableOnly.permission.permitted && reachableOnly.activation.blockers.includes("licence_licence_under_review"), reachableOnly);
const live = SA.evaluateSource({ register, licence_id: "lic-coingecko-public-api", reachability: { status: "reachable" }, admission: { decision: "candidate-only" }, gates: gates("unresolved"), packet }, { use: "public_rating", now: ANSWERED });
check("gate: today's register, admission, gates and packet block activation with named blockers",
  !live.activation.allowed && live.activation.blockers.includes("network_candidate-only") && ["D05-gateway-gates", "D10-budget-and-fx_withholds", "D11-live-ingest-switch"].every((x) => live.activation.blockers.includes(`owner_decision_${x}`)) && live.activation.blockers.some((b) => b.startsWith("gate_grant_terms")), live.activation.blockers);

// ── a recorded answer is not a yes ──
const only = (id, over) => SA.evaluateSource({ ...base, packet: { decisions: decided.decisions.map((d) => (d.id.startsWith(id) ? { ...d, ...over } : d)) } }, { use: "public_rating", now: NOW }).activation;
check("gate: a dated refusal still blocks activation", JSON.stringify(only("D10", { effect: "withholds" })) === JSON.stringify({ allowed: false, blockers: ["owner_decision_D10-budget-and-fx_withholds"] }), only("D10", { effect: "withholds" }));
check("gate: a dated answer with no recorded effect, or an unknown one, fails closed", [undefined, null, "yes"].every((effect) => only("D02", { effect }).blockers.join() === "owner_decision_D02-strict-mode-adoption_effect_unrecorded"));
const other = (admission) => SA.evaluateSource({ ...base, admission }, { use: "public_rating", now: NOW }).activation.blockers.join();
check("gate: the Ethereum finality rule does not serve another or an unnamed network", [{ decision: "admitted", slug: "base" }, { decision: "admitted" }].every((a) => other(a) === "owner_decision_D07-finality-policy_other_network"));
const today = SA.evaluateSource({ ...base, packet }, { use: "public_rating", now: ANSWERED }).activation;
check("gate: with admission and every gate passed, the real answers alone still block", today.blockers.join() === "owner_decision_D05-gateway-gates,owner_decision_D10-budget-and-fx_withholds,owner_decision_D11-live-ingest-switch", today);

// ── silence is not approval either ──
const ask = (over, use = "public_rating") => SA.evaluateSource({ ...base, ...over }, { use, now: NOW }).activation;
check("gate: the required decisions are exactly the packet's live-activation ones", JSON.stringify([...SA.REQUIRED_DECISIONS]) === JSON.stringify(packet.decisions.filter((d) => d.required_for.includes("live_activation")).map((d) => d.id)));
check("gate: a missing or empty packet blocks on every required decision", [undefined, null, {}, { decisions: [] }, { decisions: {} }].every((p) => { const a = ask({ packet: p }); return !a.allowed && SA.REQUIRED_DECISIONS.every((id) => a.blockers.includes(`owner_decision_${id}_missing`)); }));
check("gate: one required decision left out blocks, by name", SA.REQUIRED_DECISIONS.every((id) => ask({ packet: { decisions: decided.decisions.filter((d) => d.id !== id) } }).blockers.join() === `owner_decision_${id}_missing`));
check("gate: a required decision that drops its live_activation tag still counts", ask({ packet: { decisions: decided.decisions.map((d) => (d.id.startsWith("D10") ? { ...d, required_for: [], effect: "withholds" } : d)) } }).blockers.join() === "owner_decision_D10-budget-and-fx_withholds");
check("gate: a second, refusing record of a decision is not hidden by the first", ask({ packet: { decisions: [...decided.decisions, { ...decided.decisions.find((d) => d.id.startsWith("D11")), effect: "withholds" }] } }).blockers.join() === "owner_decision_D11-live-ingest-switch_withholds");
check("gate: a required decision recorded twice blocks, also when both records permit", SA.REQUIRED_DECISIONS.every((id) => ask({ packet: { decisions: [...decided.decisions, decided.decisions.find((d) => d.id === id)] } }).blockers.join() === `owner_decision_${id}_duplicate`));
check("gate: a decision dated in the future, or not dated by a real day, blocks", only("D02", { decided_on: "2026-12-17" }).blockers.join().endsWith("_date_in_future") && [true, "yes", "2026-02-30", "2026-12"].every((d) => only("D02", { decided_on: d }).blockers.join().endsWith("_date_invalid")));
check("gate: missing or empty gates block, and nothing is permitted", [undefined, null, []].every((g) => { const x = SA.evaluateSource({ ...base, gates: g }, { use: "public_rating", now: NOW }); return !x.permission.permitted && x.permission.rights.reason === "no_rights_gate" && !x.activation.allowed && x.activation.blockers.includes("gate_grant_terms_unresolved"); }));
check("gate: a gate that says pass without a reviewer, a review date or an expiry does not pass", ["reviewer", "reviewed_on", "expires_on"].every((k) => ask({ gates: gates().map((g) => (g.id === "support" ? { ...g, [k]: null } : g)) }).blockers.join() === "gate_support_unresolved"));
check("gate: two records of one gate do not pass", ask({ gates: [...gates(), { ...gates()[0], status: "blocked" }] }).blockers.join() === `gate_${gates()[0].id}_unresolved`);
check("gate: nothing is activated for a use that is not permitted", ask({ licence_id: "lic-fx-review" }).blockers.includes("not_permitted"));

// ── uses do not inherit (task 5 support) ──
const onlyPublic = gates("pass", { "rights.institutional_api": "blocked" });
const pub = SA.evaluateSource({ ...base, gates: onlyPublic }, { use: "public_rating", now: NOW });
const api = SA.evaluateSource({ ...base, gates: onlyPublic }, { use: "institutional_api", now: NOW });
check("gate: a rejected use does not inherit another use's right", pub.permission.permitted && !api.permission.permitted && api.permission.rights.status === "blocked");
const lapsed = SA.evaluateSource({ ...base, gates: base.gates.map((g) => (g.id === "rights.public_rating" ? { ...g, expires_on: "2026-12-01" } : g)) }, { use: "public_rating", now: NOW });
check("gate: a lapsed rights gate is restrictive", !lapsed.permission.permitted && lapsed.permission.rights.reason === "rights_gate_lapsed" && lapsed.activation.blockers.includes("gate_rights.public_rating_lapsed"));
check("gate: private review redistributes nothing and needs no licence channel", SA.evaluateSource({ ...base, licence_id: "lic-fx-review" }, { use: "private_review", now: NOW }).permission.licence.decision === "not_redistributed");
check("gate: an unknown use is refused", (() => { try { SA.evaluateSource(base, { use: "everything", now: NOW }); return false; } catch { return true; } })());

// ── Gateway packet and access-path comparison (tasks 4, 5) ──
check("packet: 15 Gateway gates, each with a private check, a public record and a restrictive outcome", packet.gateway_packet.length === 15 && packet.gateway_packet.every((g) => g.owner_checks_privately && /reviewer/.test(g.record_publicly) && g.restrictive_outcome));
check("packet: every use has its own rights gate", SA.USES.every((u) => packet.gateway_packet.some((g) => g.id === `rights.${u}`)));
const gw = maybe("docs/decisions/gateway-eligibility.json");
if (gw) check("packet ↔ #884 gateway record: the same 15 gate ids, all still unresolved", JSON.stringify(gw.gates.map((g) => g.id)) === JSON.stringify(packet.gateway_packet.map((g) => g.id)) && gw.gates.every((g) => g.status === "unresolved"));
else skip("packet ↔ #884 gateway record", "docs/decisions/gateway-eligibility.json not in this checkout");
const cmp = packet.access_path_comparison;
check("comparison: five uses, each with needs, allowed, archival limit and cost", cmp.uses.length === 5 && cmp.uses.every((u) => u.needs && u.allowed && u.archival_limit && u.cost) && JSON.stringify(cmp.uses.map((u) => u.use)) === JSON.stringify(SA.USES));
check("comparison: no cell asserts a vendor term (allowed is unresolved, archive unverified, cost unknown)", cmp.uses.every((u) => /^unresolved/.test(u.allowed) && /^unverified/.test(u.archival_limit) && /^unknown/.test(u.cost)));
check("comparison: the four excluded access paths are named with reasons", cmp.excluded_paths.length === 4 && cmp.excluded_paths.every((p) => p.reason));

// ── pinned reads and assurance (tasks 6, 7) ──
check("assumptions: ten pinned-read assumptions, each with a check, a failure class and a status", packet.pinned_read_assumptions.length === 10 && packet.pinned_read_assumptions.every((a) => a.check && a.failure && a.status));
const mm = maybe("docs/decisions/gateway-method-matrix.json");
if (mm && adm) {
  const proof = mm.methods.find((m) => m.method === "eth_getProof");
  const eth = adm.production.find((n) => n.slug === "ethereum");
  check("assumption A9 is resolved (D08): receipts are in Ethereum's method_set and not refused; eth_getProof is refused and not listed", proof.fixture === "refused_by_allowlist" && !eth.method_set.includes("eth_getProof")
    && eth.method_set.includes("eth_getTransactionReceipt") && mm.methods.find((m) => m.method === "eth_getTransactionReceipt").fixture !== "refused_by_allowlist" && /resolved by D08/.test(packet.pinned_read_assumptions.find((a) => a.id === "A9").status));
} else skip("assumption A9 against #884", "method matrix or admission record not in this checkout");
const lv = Object.fromEntries(packet.assurance_evidence.map((a) => [a.level, a]));
check("assurance: four levels; finalized, proof-backed and independent claims are not claimable today, each with the missing evidence named",
  Object.keys(lv).join() === "observed,finalized,same_source_consistency,independent_consensus" && ["finalized", "same_source_consistency", "independent_consensus"].every((k) => /not claimable/.test(lv[k].today) && lv[k].evidence.length >= 3));
const sg = fs.existsSync(path.join(root, "worker/lib/chain/strict-gateway.js")) ? await import(pathToFileURL(path.join(root, "worker/lib/chain/strict-gateway.js")).href) : null;
if (sg) check("assurance levels match strict-gateway ASSURANCE (#884)", ["independent_consensus", "same_source_consistency"].every((l) => sg.ASSURANCE.includes(l) && lv[l]));
else skip("assurance levels vs strict-gateway", "worker/lib/chain/strict-gateway.js not in this checkout");

// ── cost categories (task 16 follow-up) ──
const cm = fs.existsSync(path.join(root, "worker/lib/cost-model.js")) ? await import(pathToFileURL(path.join(root, "worker/lib/cost-model.js")).href) : null;
const mapped = Object.values(packet.cost_categories.map).flat();
check("cost categories: storage, replay, API and report are separate, no meter in two", ["storage", "replay", "api", "report"].every((k) => packet.cost_categories.map[k].length) && new Set(mapped).size === mapped.length);
if (cm) check("cost categories cover every #793 meter exactly once", JSON.stringify([...mapped].sort()) === JSON.stringify([...cm.METERED_UNITS].sort()), { missing: cm.METERED_UNITS.filter((u) => !mapped.includes(u)) });
else skip("cost categories vs #793 meters", "worker/lib/cost-model.js not in this checkout");

// ── hygiene ──
const text = fs.readFileSync(path.join(root, "docs/decisions/source-activation-packet.json"), "utf8");
check("packet holds no price figure, account identifier or credential", !/(\$|USD\s?|CHF\s?)\d/.test(text) && !/0x[0-9a-fA-F]{40}/.test(text) && !/(api[_-]?key|secret|token)\s*[:=]/i.test(text));

console.log(`\n${pass}/${pass + fail} source-activation checks passed${skipped ? ` (${skipped} skipped: PR #884 files absent)` : ""}`);
console.log("suite-result " + JSON.stringify({ suite: "source-activation", passed: pass, failed: fail, total: pass + fail, skipped }));
process.exit(fail ? 1 : 0);
