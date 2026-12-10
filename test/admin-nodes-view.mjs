// Read-only Blockchain nodes view (#244): renders Session 13's #427 payloads
// (built from the real modules) and the #359 read responses.
// Offline: no network, no DOM; the renderers return strings.
import fs from "node:fs";
import {
  escapeHtml, redact, renderGate, renderAuditReceipts, errorCode, renderFleet, renderNodeDetail, renderScoreSource, renderHistory,
  fromEnrollmentList, fromEnrollmentDetail,
} from "../assets/js/admin-nodes-view.js";
import { buildWorld, fleetPayload, nodeDetailPayload, scoreImpactPayload } from "./sim/ops-payloads.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const CONTROL = /<\s*(button|form|input|select|textarea)\b|\bon[a-z]+\s*=|javascript:/i;
const SIGN_IN = /sign[\s-]?in|log[\s-]?in/i;
const VARIANTS = ["steady", "no_spare", "outage", "stale"];
const ROLES = ["owner", "infra_operator", "auditor"];
const WIDTHS = ["desktop", "390"];

// ---- every #427 payload renders read-only ----------------------------------------
const rendered = [];
for (const v of VARIANTS) {
  const w = await buildWorld(v);
  for (const role of ROLES) for (const width of WIDTHS) {
    const f = fleetPayload(w, { role, width });
    rendered.push({ v, role, width, screen: "fleet", p: f, html: renderFleet(f) });
    for (const r of f.rows || []) {
      const n = nodeDetailPayload(w, r.endpoint_id, { role, width });
      rendered.push({ v, role, width, screen: "node", p: n, html: renderNodeDetail(n) });
    }
  }
  const s = await scoreImpactPayload(w);
  rendered.push({ v, screen: "score", p: s, html: renderScoreSource(s) });
}
check(`rendered ${rendered.length} #427 payloads across ${VARIANTS.length} incidents, ${ROLES.length} roles and 2 widths`, rendered.length >= 100, rendered.length);
const withControl = rendered.filter((r) => CONTROL.test(r.html));
check("no rendered screen holds a control, form or inline handler (read-only for every role)", withControl.length === 0, withControl.map((r) => [r.v, r.role, r.width, r.screen]));

const fleets = rendered.filter((r) => r.screen === "fleet");
check("every fleet row renders four separate dimension cells (never one merged status)",
  fleets.every((r) => (r.html.match(/data-dim="/g) || []).length === 4 * r.p.rows.length), fleets.map((r) => r.p.rows.length));
check("every health text and eligibility text in the payloads appears, escaped, in the fleet",
  fleets.every((r) => r.p.rows.every((row) => [...(row.health_text || []), ...(row.eligibility_text || [])].every((t) => r.html.includes(escapeHtml(t))))));
check("a simulator source is labelled as not eligible in production",
  fleets.every((r) => r.p.rows.filter((x) => x.is_simulator).every(() => r.html.includes("Simulator: not eligible in production"))) && fleets.some((r) => r.p.rows.some((x) => x.is_simulator)));
const unverified = fleets.flatMap((r) => r.p.rows.filter((x) => x.last_verified_block == null).map(() => r));
check("a source that never verified reads Unknown, never block 0", unverified.length > 0 && unverified.every((r) => /Unknown/.test(r.html) && !/Block 0\b/.test(r.html)));

const nodes = rendered.filter((r) => r.screen === "node");
const auditorNodes = nodes.filter((r) => r.role === "auditor");
check("the auditor reads 'can inspect but not change' and is shown no action list (even where the base lacks #292 role filtering)",
  auditorNodes.length > 0 && auditorNodes.every((r) => r.html.includes("you can inspect but not change") && !r.html.includes("Actions your role holds")));
const narrow = nodes.filter((r) => r.width === "390" && r.role !== "auditor");
check("390px node detail is read-only triage with no action list", narrow.length > 0 && narrow.every((r) => r.html.includes("Triage view: read-only") && !r.html.includes("Actions your role holds")));
const desk = nodes.filter((r) => r.width === "desktop" && r.role !== "auditor" && r.p.actions?.length);
check("desktop operator detail lists held actions as text only, with their permissions",
  desk.length > 0 && desk.every((r) => r.p.actions.every((a) => r.html.includes(escapeHtml(a.permission)))) && desk.every((r) => !CONTROL.test(r.html)));

const scores = rendered.filter((r) => r.screen === "score");
const withheld = scores.filter((r) => r.p.status === "withheld" || r.p.value == null);
check("a withheld score input reads Withheld, never 0", withheld.length > 0 && withheld.every((r) => r.html.includes('data-value="withheld"') && !/>\s*0\s*</.test(r.html)), withheld.map((r) => r.v));
check("the outage incident withholds the input", scores.find((r) => r.v === "outage")?.html.includes("Withheld"));
const present = scores.filter((r) => r.p.value != null && r.p.status !== "withheld");
check("a served input shows its value and freshness", present.every((r) => r.html.includes('data-value="present"') && r.html.includes("Freshness:")), present.map((r) => r.v));

// ---- gates ------------------------------------------------------------------------
check("HTTP 401 renders the re-auth state (session ended), not Not found", renderGate(401).includes('data-gate="reauth"') && renderGate(401).includes("Session ended") && !renderGate(401).includes("Not found"));
for (const s of [403, 404]) check(`HTTP ${s} with no known code renders "Not found", never a sign-in prompt`, renderGate(s).includes("Not found") && !SIGN_IN.test(renderGate(s)) && renderGate(s, { error: "forbidden" }).includes("Not found"));
check("403 step_up_required/expired renders the step-up state", ["step_up_required", "step_up_expired"].every((c) => renderGate(403, { error: c }).includes('data-gate="step_up_expired"')));
check("403 identity_* renders the identity state", ["identity_unverified", "identity_link_required", "identity_link_expired"].every((c) => renderGate(403, { error: c }).includes('data-gate="identity_unverified"')));
check("a step-up code on 404 or 500 does not change the gate", renderGate(404, { error: "step_up_required" }).includes("Not found") && renderGate(500, { error: "identity_unverified" }).includes('data-gate="unavailable"'));
const LEAK = "fx-" + Math.random().toString(36).slice(2);
const leaky = [renderGate(403, { error: LEAK, message: LEAK, detail: LEAK }), renderGate(500, { error: "internal", message: LEAK, stack: LEAK }), renderGate(401, { message: LEAK }), renderGate(403, { error: "step_up_required", message: LEAK })];
check("server error text and unknown codes are never echoed", leaky.every((h) => !h.includes(LEAK)) && errorCode({ error: LEAK }) === null && errorCode({ error: "step_up_required" }) === "step_up_required" && errorCode(null) === null && errorCode({ error: { x: 1 } }) === null);
check("a denied payload renders Not found, not an empty fleet", renderFleet({ screen: "fleet", denied: true, rows: [] }).includes("Not found") && renderNodeDetail({ denied: true }).includes("Not found"));
check("identity unverified, step-up expired and unavailable gates are worded", ["identity_unverified", "step_up_expired", "unavailable", 500].every((g) => !renderGate(g).includes("Not found")) && renderGate("identity_unverified").includes("Identity not verified"));

// ---- escaping and redaction ------------------------------------------------------------
const hostile = "<img src=x onerror=alert(1)>";
const evilFleet = { screen: "fleet", role: "owner", rows: [{ endpoint_id: hostile, provider_id: '"><script>x()</script>', owner_class: hostile, dimensions: { transport: hostile }, health: hostile, health_text: [hostile], eligibility_text: [hostile], fallback_state: hostile }] };
const evilHtml = renderFleet(evilFleet) + renderNodeDetail({ ...evilFleet.rows[0], note: hostile, actions: [{ action: hostile, permission: hostile }] }) + renderScoreSource({ status: hostile, value: hostile, text: hostile, freshness: { status: hostile, fallback_note: hostile } }) + renderHistory([{ kind: hostile, reason: hostile, actor_id: hostile, evidence_ref: hostile }]);
check("payload text is escaped everywhere (no tag or handler from data reaches the markup)", !/<img|<script/i.test(evilHtml) && !/<[^>]*\sonerror=/i.test(evilHtml.replace(/"[^"]*"/g, '""')));
check("a pill class from data cannot break out of the attribute", !/onmouseover="/.test(renderFleet({ rows: [{ endpoint_id: "a", dimensions: { transport: 'x" onmouseover="y' } }] })));
const FAKE = "fx-" + Math.random().toString(36).slice(2);
const secretRow = { endpoint_id: "E1", provider_id: "p", rpc_url: `https://node.example/${FAKE}`, api_key: FAKE, auth_token: FAKE, credential_ref: "cred:fixture/1", nested: { password: FAKE } };
const red = redact(secretRow);
check("redact drops secret-shaped and URL fields and keeps *_ref", !JSON.stringify(red).includes(FAKE) && red.credential_ref === "cred:fixture/1");
check("rendered detail never contains a secret-shaped field's value", !renderNodeDetail(secretRow).includes(FAKE) && !renderFleet({ rows: [secretRow] }).includes(FAKE));

// ---- empty owner list ------------------------------------------------------------------
const managedOnly = renderFleet({ rows: [{ endpoint_id: "M1", provider_id: "cloud", owner_class: "third_party", dimensions: {} }] });
check("an empty owner-node list is worded as a healthy state", managedOnly.includes('data-state="no_owner_nodes"') && managedOnly.includes("healthy state"));
check("no endpoints at all is worded, not an error", renderFleet({ rows: [] }).includes('data-state="no_endpoints"'));

// ---- #359 read responses -----------------------------------------------------------------
const list = { success: true, endpoints: [
  { id: "E-own", provider_id: "owner-node", chain_id: "c", enrollment_state: "canary", state: "canary", last_verification: "pass", traffic_bps: 500, version: 3, last_verified_at: 1700000000000 },
  { id: "E-new", provider_id: "owner-node", chain_id: "c", state: "registered", last_verification: null, traffic_bps: 0, version: 1, last_verified_at: null },
] };
const lf = fromEnrollmentList(list);
const lh = renderFleet(lf);
check("#359 list: verification and serving map from the row; health stays Unknown (no health data in that route)",
  lf.rows[0].dimensions.chain_verification === "verified" && lf.rows[0].dimensions.scoring_source === "serving" && lf.rows[1].dimensions.scoring_source === "not_serving" && lf.rows[1].dimensions.chain_verification === null && lh.includes("Unknown: no health data in this view"));
check("#359 list: an unknown dimension renders Unknown, never a colour of its own", (lh.match(/pill--unknown/g) || []).length >= 4);
const detail = { success: true, endpoint: { id: "E-own", provider_id: "owner-node", state: "quarantined", traffic_bps: 0, version: 5, last_verified_block: { number: 120, hash: "0xab", passed: true, at: 1 } },
  history: [
    { kind: "register", from_state: null, to_state: "registered", actor_id: "fixture:owner", reason: "onboard", evidence_ref: null, created_at: 1700000000000 },
    { kind: "guard_quarantine", from_state: "canary", to_state: "quarantined", actor_id: "system:guard", reason: "finalized_divergence", evidence_ref: "shadow:r1", created_at: 1700000100 },
  ] };
const dh = renderNodeDetail(fromEnrollmentDetail(detail, { role: "auditor" }), { history: detail.history });
check("#359 detail: last verified block and allocation are shown", dh.includes("Block 120") && dh.includes("Allocation: 0%"));
check("#359 detail: history shows the guard quarantine with actor, evidence and an ISO time (ms and s)",
  dh.includes("system:guard") && dh.includes("shadow:r1") && dh.includes("2023-11-14T22:13:20Z") && dh.includes("2023-11-14T22:15:00Z"));
check("history with no rows is worded", renderHistory([]).includes("No recorded changes"));

// ---- audit receipts (#357 GET /api/admin/audit?target=&verify=1) ----------------------------
const ents = [
  { chain_seq: 7, created_at: 1700000000000, action: "node_quarantine", actor_id: "fixture:operator", actor_role: "infra_operator", outcome: "ok", reason: "drill", before_json: '{"x":"BEFORE-SNAPSHOT"}', after_json: '{"x":"AFTER-SNAPSHOT"}' },
  { chain_seq: null, recorded: false, created_at: 1700000001000, action: "node_restore", actor_id: "fixture:operator", outcome: "denied", reason: "step_up_required" },
];
const rOk = renderAuditReceipts({ entries: ents, chain: { ok: true, checked: 12, problems: [] } });
check("receipts: verified chain banner says hash-chained, not signed", rOk.includes('data-chain="ok"') && rOk.includes("12 rows") && rOk.includes("not signed"));
check("receipts: chain position or 'not recorded in the chain'", rOk.includes("#7") && rOk.includes("not recorded in the chain"));
check("receipts: before/after snapshots are not shown", !rOk.includes("BEFORE-SNAPSHOT") && !rOk.includes("AFTER-SNAPSHOT"));
const rBad = renderAuditReceipts({ entries: ents, chain: { ok: false, checked: 12, problems: [{ kind: "missing", seq: 3 }, { kind: "missing", seq: 4 }, { kind: "edited", seq: 5, detail: LEAK }] } });
check("receipts: a broken chain is counted by kind, marked unconfirmed, without problem detail", rBad.includes('data-chain="problems"') && rBad.includes("2 missing") && rBad.includes("1 edited") && rBad.includes("unconfirmed") && !rBad.includes(LEAK) && !rBad.includes('data-chain="ok"'), rBad.slice(0, 300));
check("receipts: no chain result reads unverified; no entries is worded", renderAuditReceipts({ entries: [] }).includes('data-chain="unverified"') && renderAuditReceipts({ entries: [] }).includes("No audit entries"));
const rEvil = renderAuditReceipts({ entries: [{ chain_seq: hostile, action: hostile, actor_id: hostile, actor_role: hostile, outcome: hostile, reason: hostile, created_at: hostile, api_key: LEAK }], chain: { ok: false, problems: [{ kind: hostile }] } });
check("receipts: data is escaped and secret-shaped fields dropped", !/<img|<script/i.test(rEvil) && !rEvil.includes(LEAK) && !/<[^>]*\sonerror=/i.test(rEvil.replace(/"[^"]*"/g, '""')) && rEvil.includes("1 other"));

// ---- the page script is read-only ---------------------------------------------------------
const page = fs.readFileSync(new URL("../assets/js/admin-nodes.js", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../admin/nodes.html", import.meta.url), "utf8");
check("the page script only issues GET requests to the #359 node routes and the #357 audit route",
  !/method\s*:/i.test(page) && (page.match(/fetch\(/g) || []).length === 1 && /"\/api\/admin\/nodes"/.test(page) && /"\/api\/admin\/audit\?verify=1&target="/.test(page) && !/\/api\/(?!admin\/nodes|admin\/audit\?)/.test(page));
check("the page script passes the error body to the gate and re-auths on a 401 from the audit route", page.includes("renderGate(r.status, r.body)") && /audit\.status === 401\) html = renderGate\(401\)/.test(page));
check("the page is noindex, has no inline script and no form controls", html.includes("noindex") && !/<script(?![^>]*\ssrc=)[^>]*>/.test(html) && !CONTROL.test(html));
check("the page builds links with textContent and encodeURIComponent, not from markup", page.includes("textContent") && page.includes("encodeURIComponent"));

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nadmin-nodes-view: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
