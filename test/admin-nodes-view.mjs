// Read-only Blockchain nodes view (#244): renders Session 13's #427 payloads
// (built from the real modules) and the #359 read responses.
// Offline: no network, no DOM; the renderers return strings.
import fs from "node:fs";
import crypto from "node:crypto";
import {
  escapeHtml, redact, renderGate, renderAuditReceipts, errorCode, renderFleet, renderNodeDetail, renderScoreSource, renderHistory,
  fromEnrollmentList, withHealth, fromEnrollmentDetail, hostingLabel, servingFacts, traceFacts, renderTransitionDenied, NEXT_BY_STATE, STATE_LABELS, stateLabel,
} from "../assets/js/admin-nodes-view.js";
import { traceInput } from "../worker/lib/chain/input-trace.js";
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
check("HTTP 401 renders the re-auth state (sign in, and come back), not Not found", renderGate(401).includes('data-gate="reauth"') && renderGate(401).includes("<h2>Sign in required</h2>") && renderGate(401).includes("or your session has ended") && renderGate(401).includes('href="/account/?next=%2Fadmin%2F"') && !renderGate(401).includes("Not found"));
for (const s of [403, 404]) check(`HTTP ${s} with no known code renders "Not found", never a sign-in prompt`, renderGate(s).includes("Not found") && !SIGN_IN.test(renderGate(s)) && renderGate(s, { error: "forbidden" }).includes("Not found"));
check("403 step_up_required/expired renders the step-up state", ["step_up_required", "step_up_expired"].every((c) => renderGate(403, { error: c }).includes('data-gate="step_up_expired"')));
check("403 identity_* renders the identity state", ["identity_unverified", "identity_link_required", "identity_link_expired"].every((c) => renderGate(403, { error: c }).includes('data-gate="identity_unverified"')));
check("a step-up code on 404 or 500 does not change the gate", renderGate(404, { error: "step_up_required" }).includes("Not found") && renderGate(500, { error: "identity_unverified" }).includes('data-gate="unavailable"'));
const LEAK = "fx-" + crypto.randomBytes(8).toString("hex");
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
const FAKE = "fx-" + crypto.randomBytes(8).toString("hex");
const secretRow = { endpoint_id: "E1", provider_id: "p", rpc_url: `https://node.example/${FAKE}`, api_key: FAKE, auth_token: FAKE, credential_ref: "cred:fixture/1", nested: { password: FAKE } };
const red = redact(secretRow);
check("redact drops secret-shaped and URL fields and keeps *_ref", !JSON.stringify(red).includes(FAKE) && red.credential_ref === "cred:fixture/1");
check("rendered detail never contains a secret-shaped field's value", !renderNodeDetail(secretRow).includes(FAKE) && !renderFleet({ rows: [secretRow] }).includes(FAKE));

// ---- S08-33/34/37: serving facts, host vs transport, site vs replica ----------------------
{
  const full = renderNodeDetail({ endpoint_id: "E1", provider_id: "p", owner_class: "designated_owner", hosting: "on_prem",
    dimensions: { transport: "disconnected", scoring_source: "serving" }, read_class: "archive_reads", health_age_ms: 90e3,
    last_verified_block: 120, site: "site-2", replica: "b1" });
  check("S08-33: detail shows read capability, health age and the finalized checkpoint of what serves",
    /Read capability<\/dt><dd>archive reads/i.test(full) && full.includes("2 min ago") && /Finalized checkpoint<\/dt><dd>Block 120/.test(full), full);
  check("S08-37: site and replica are two separate facts", /Site<\/dt><dd>site-2/.test(full) && /Replica<\/dt><dd>b1/.test(full));
  check("S08-34: host location (hosting) and connector transport are worded apart",
    full.includes("On-premises node") && /Connection<\/dt><dd><span[^>]*>disconnected/i.test(full) && !/On-premises node[^<]*disconnected/i.test(full), full);
  const bare = servingFacts({});
  check("S08-33/37: absent facts read 'not reported', never a guessed capability, age, site or replica",
    (bare.match(/Not reported/g) || []).length === 3 && bare.includes("Age not reported") && bare.includes("Unknown: not verified yet"), bare);
  const hostile = servingFacts({ read_class: "<img src=x onerror=1>", site: "<b>", replica: "\" onmouseover=\"x" });
  check("S08-33: serving facts are escaped", !hostile.includes("<img") && !hostile.includes("<b>") && !hostile.includes('" onmouseover'), hostile);
  const fromPayload = rendered.filter((r) => r.screen === "node");
  check("S08-33: every #427 node payload renders the serving facts block (absent fields stated, documented gap)",
    fromPayload.length > 0 && fromPayload.every((r) => r.html.includes('data-facts="serving"')));
}

// ---- S08-38: score input → exact source snapshot (#388 traceInput record) -----------------
{
  const H = (c) => "0x" + c.repeat(64);
  const routed = { ok: true, value: "42", attemptId: "att-1", observedAt: 1,
    routing: { servedAs: "fallback", fallbackReason: "probe_failed",
      attempts: [{ endpointId: "OWN", ok: false, code: "unavailable" }, { endpointId: "INC", ok: true }],
      trace: { revisionId: "rev-7", contentHash: H("c"), endpointId: "INC", endpointVersion: 3, op: "eth_call", request: {}, block: { number: 118, hash: H("b") } } } };
  const rec = traceInput({ inputId: "score:K:token_balance", chainId: "fx", routed, checkpoint: { number: 120, hash: H("d") } });
  const html = renderScoreSource({ status: "served", value: 1, freshness: {}, trace: rec });
  check("S08-38: the score source shows revision, content hash, block and checkpoint of the exact snapshot",
    html.includes("rev-7") && html.includes("Block 118") && html.includes("Block 120") && html.includes(H("c").slice(0, 8)) && html.includes(H("d").slice(0, 8)), html);
  check("S08-38: a fallback read names the intended endpoint, the actual one and the reason", html.includes('data-trace="fallback"') && /INC v3 \(intended OWN; fell back: probe failed\)/i.test(html), html);
  const named = renderScoreSource({ status: "served", value: 1, freshness: {}, trace: { ...rec, provider_id: "cloud-rpc", intended_provider_id: "owner-node" } });
  check("S08-N17: the snapshot names the actual provider and the intended one after a fallback", /Provider<\/dt><dd>cloud-rpc \(intended owner-node\)/.test(named), named);
  check("S08-N17: a trace without a provider reads 'Not recorded'", /Provider<\/dt><dd>Not recorded/.test(html));
  check("S08-38: no trace record is stated, never an invented snapshot", renderScoreSource({ status: "withheld", freshness: {} }).includes('data-trace="none"'));
  check("S08-38: trace text is escaped", !traceFacts({ endpoint_id: "<script>", revision_id: "<img src=x>" }).includes("<script>"));
}

// S08-39: health is rendered as text, lists and captioned tables only. Any future
// graph must arrive with a text equivalent; until then no screen draws one.
check("S08-39: no rendered screen draws a graph (svg, canvas or img) without a text equivalent",
  rendered.every((r) => !/<\s*(svg|canvas|img)\b/i.test(r.html)) && rendered.filter((r) => r.screen === "node").every((r) => /<h3>Health<\/h3><ul><li>/.test(r.html)));

// ---- S08-N23: refused, expired and unconfigured are three different states ---------------
{
  const refused = renderGate(403, { error: "forbidden" }), expired = renderGate(403, { error: "step_up_expired" });
  const unconfigured = renderGate(503, { error: "criteria_missing" }), badLadder = renderGate(503, { error: "criteria_invalid_ladder" });
  const transient = renderGate(503, null);
  const gate = (h) => (h.match(/data-gate="([a-z_]+)"/) || [])[1];
  check("S08-N23: refused, expired and unconfigured render three different gates",
    new Set([gate(refused), gate(expired), gate(unconfigured)]).size === 3 && gate(refused) === "not_found" && gate(expired) === "step_up_expired" && gate(unconfigured) === "not_configured", [gate(refused), gate(expired), gate(unconfigured)]);
  check("S08-N23: an invalid criteria ladder is also unconfigured, and a plain 503 stays 'unavailable' (retry may help)",
    gate(badLadder) === "not_configured" && gate(transient) === "unavailable" && /retrying will not help/.test(unconfigured) && !/retrying/.test(transient));
  check("S08-N23: a configuration code on 403 or 500 does not change the gate", gate(renderGate(403, { error: "criteria_missing" })) === "not_found" && gate(renderGate(500, { error: "criteria_missing" })) === "unavailable");
}

// S08-N26: the hosting labels the runbooks and contracts use are the view's own labels.
{
  const labels = ["on_prem", "private_vm", "external_rpc"].map(hostingLabel);
  const docs = ["docs/data-contracts/admin-nodes-view.md", "docs/architecture/connector-portability.md"].map((f) => fs.readFileSync(f, "utf8"));
  check("S08-N26: on-premises, private VM and hosted RPC labels are distinct and match the contract doc",
    new Set(labels).size === 3 && labels.every((l) => docs[0].includes(l)) && hostingLabel(null) === "Hosting not recorded" && docs[0].includes("Hosting not recorded"), labels);
  check("S08-N26: no doc still claims the registry lacks a hosting column (0038 is on main)", docs.every((d) => !/no hosting (column|field)/i.test(d)));
}

// S08-N25: owner and infrastructure-operator presentation follows the server's
// response (its action list), never the role name.
{
  const base = { endpoint_id: "E1", provider_id: "p", owner_class: "designated_owner", dimensions: {}, width: "desktop" };
  const opNone = renderNodeDetail({ ...base, role: "infra_operator", actions: [] });
  const ownerSome = renderNodeDetail({ ...base, role: "owner", actions: [{ action: "quarantine", permission: "endpoint.quarantine", step_up: true }] });
  const opSome = renderNodeDetail({ ...base, role: "infra_operator", actions: [{ action: "quarantine", permission: "endpoint.quarantine" }] });
  check("S08-N25: the action list is the server's: none listed when the response has none, whatever the role",
    !opNone.includes("ds-nodes__actions") && ownerSome.includes("endpoint.quarantine, step-up") && opSome.includes("(endpoint.quarantine)") && !opSome.includes("step-up"), { opNone, opSome });
  check("S08-N25: the same role with a different response renders differently (no role-derived actions)", opNone !== opSome);
}
// S08-N28: a healthy node can still be ineligible for a read workload.
{
  const row = { endpoint_id: "H1", provider_id: "p", owner_class: "designated_owner", health: "healthy", health_text: ["Probe passed"],
    eligibility_text: ["Not eligible for archive reads: capability not verified"],
    dimensions: { transport: "connected", chain_verification: "verified", routing_eligibility: "ineligible", scoring_source: "none" } };
  const f = renderFleet({ rows: [row] }), d = renderNodeDetail({ ...row, role: "auditor" });
  check("S08-N28: healthy and ineligible are shown together, in separate cells, with the eligibility reason",
    /pill--healthy/.test(f) && /pill--ineligible/.test(f) && f.includes("capability not verified") && /<h3>Routing eligibility<\/h3><ul><li>Not eligible for archive reads/.test(d), d);
}

// S08-N29 (found in the 390px keyboard pass): an unknown owner class never
// becomes "no owner nodes" or "managed sources are serving".
{
  const noClass = fromEnrollmentList({ success: true, endpoints: [
    { id: "E-own", provider_id: "owner-node", chain_id: "c", state: "canary", traffic_bps: 500, version: 3 },
    { id: "E-tp", provider_id: "cloud-rpc", chain_id: "c", state: "serving", traffic_bps: 9500, version: 2 }] });
  const html = renderFleet(noClass);
  check("S08-N29: rows without an owner class make no zero-owner or serving claim",
    html.includes('data-state="owner_class_not_recorded"') && html.includes("2 endpoints") && !/No owner nodes|healthy state|are serving/.test(html), html.slice(0, 600));
  const withClass = fromEnrollmentList({ success: true, endpoints: [
    { id: "E-own", provider_id: "owner-node", owner_class: "designated_owner", hosting: "on_prem", chain_id: "c", state: "canary", traffic_bps: 500, version: 3 },
    { id: "E-tp", provider_id: "cloud-rpc", owner_class: "third_party", hosting: "external_rpc", chain_id: "c", state: "serving", traffic_bps: 9500, version: 2 }] });
  const h2 = renderFleet(withClass);
  check("S08-N29: with #359's owner_class and hosting the fleet labels owner and managed rows and makes no zero-owner note",
    !/owner_class_not_recorded|no_owner_nodes/.test(h2) && h2.includes("Owner node") && h2.includes("Managed provider") && h2.includes("On-premises node") && h2.includes("External hosted RPC"));
}

// S08-N32: a stale operator request (#359 answers 409 version_conflict, an
// AuditError through guarded()) gets a precise review instruction, not an error.
{
  const stale = renderTransitionDenied(409, { success: false, error: "version_conflict" });
  check("S08-N32: a stale request says someone changed the endpoint first and to reload and review before retrying",
    /Someone else changed this endpoint first/.test(stale) && /reload and review the current state/.test(stale) && !CONTROL.test(stale), stale);
}

// ---- empty owner list ------------------------------------------------------------------
const managedOnly = renderFleet({ rows: [{ endpoint_id: "M1", provider_id: "cloud", owner_class: "third_party", dimensions: { scoring_source: "serving" } }] });
check("an empty owner-node list is worded as a healthy state while a managed source serves", managedOnly.includes('data-state="no_owner_nodes"') && managedOnly.includes("healthy state"));
check("no endpoints at all is worded, not an error", renderFleet({ rows: [] }).includes('data-state="no_endpoints"'));
// S08-32: zero owner nodes vs unavailable provider telemetry.
const noTelemetry = renderFleet({ rows: [{ endpoint_id: "M1", provider_id: "cloud", owner_class: "third_party", health: "unknown", dimensions: {} }] });
const simOnlyServing = renderFleet({ rows: [{ endpoint_id: "S1", provider_id: "sim", owner_class: "third_party", is_simulator: true, dimensions: { scoring_source: "serving" } }] });
check("S08-32: zero owner nodes with no managed telemetry is its own state and never claims healthy",
  noTelemetry.includes('data-state="no_owner_nodes_telemetry_unavailable"') && !/healthy state|are serving/.test(noTelemetry), noTelemetry);
check("S08-32: a simulator reported serving does not make zero owner nodes healthy", simOnlyServing.includes("no_owner_nodes_telemetry_unavailable") && !simOnlyServing.includes("healthy state"));
check("S08-32: with no endpoints at all no owner-node or serving claim is made", !/no_owner_nodes|are serving/.test(renderFleet({ rows: [] })));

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

// ---- S08 queue: hosting, wrong network, revisions, accessibility, denied → next ----------
{
  const base = { endpoint_id: "ep-h", provider_id: "own", owner_class: "designated_owner", dimensions: { transport: "connected", chain_verification: "verified", routing_eligibility: "eligible", scoring_source: "serving" }, health: "healthy" };
  const labels = ["on_prem", "private_vm", "external_rpc"].map(hostingLabel);
  const fleetH = renderFleet({ rows: ["on_prem", "private_vm", "external_rpc", null].map((h, i) => ({ ...base, endpoint_id: "ep-" + i, hosting: h })) });
  check("S08-083: on-prem, private VM and external hosted RPC have three distinct labels, all rendered in the fleet",
    new Set(labels).size === 3 && labels.every((l) => fleetH.includes(l)), labels);
  check("S08-083: an endpoint with no hosting recorded reads 'Hosting not recorded', never a guessed kind",
    fleetH.includes('data-hosting="not_recorded"') && fleetH.includes("Hosting not recorded") && hostingLabel("datacenter") === "Hosting not recorded");
  check("S08-083: node detail names the hosting next to the source class", renderNodeDetail({ ...base, hosting: "private_vm" }).includes("Owner node · Private VM"));

  const wrong = renderNodeDetail({ ...base, dimensions: { ...base.dimensions, chain_verification: "wrong_network", routing_eligibility: "ineligible" } });
  const wrongFleet = renderFleet({ rows: [{ ...base, dimensions: { ...base.dimensions, chain_verification: "wrong_network" } }] });
  check("S08-084: a wrong-network endpoint has its own worded state (not 'failed', not merged into health)",
    wrong.includes('data-state="wrong_network"') && wrong.includes("reports a different chain") && wrongFleet.includes(">Wrong network<") && !wrongFleet.includes("data-state=\"wrong_network\""));
  const gates = { denied: renderGate(403), expired: renderGate(403, { error: "step_up_expired" }), unavailable: renderGate(503), reauth: renderGate(401) };
  const gateKeys = Object.values(gates).map((h) => /data-gate="([a-z_]+)"/.exec(h)[1]);
  check("S08-084: role-denied, step-up expired, unavailable, session-ended and wrong-network are five different states",
    new Set([...gateKeys, "wrong_network"]).size === 5 && gateKeys.join() === "not_found,step_up_expired,unavailable,reauth", gateKeys);

  const rev = (cur, obs) => renderFleet({ revision: cur && { id: cur }, observed_revision: obs && { id: obs }, rows: [base] });
  check("S08-085: current routing revision and the router's observed revision are shown and compared",
    rev("rev-2", "rev-2").includes('data-revision="in_sync"') && rev("rev-2", "rev-1").includes('data-revision="behind"') && rev("rev-2", "rev-1").includes("rev-1") && rev("rev-2", null).includes('data-revision="unreported"'));
  check("S08-085: no revision data renders no revision claim", !rev(null, null).includes("data-revision"));
  const hash = "0x" + "ab".repeat(32);
  const det = renderNodeDetail(fromEnrollmentDetail({ endpoint: { id: "ep-c", provider_id: "own", state: "serving", traffic_bps: 1000, last_verified_block: { number: 812, hash, passed: true, at: 1 } } }));
  check("S08-085: node detail shows the last verified checkpoint (block and shortened hash) and the fallback state",
    det.includes("Last verified checkpoint: Block 812") && det.includes("0xabababab…ababab") && det.includes("Fallback: Unknown"));

  const narrowFleet = rendered.filter((r) => r.screen === "fleet" && r.width === "390" && !r.p.denied && (r.p.rows || []).length);
  check("S08-086: the 390px fleet table is a labelled, keyboard-focusable scroll region with a caption and header cells",
    narrowFleet.length > 0 && narrowFleet.every((r) => /role="region" aria-label="[^"]+" tabindex="0"/.test(r.html) && r.html.includes("<caption>") && /<th scope="col">/.test(r.html) && /<th scope="row">/.test(r.html)));
  check("S08-086: the history table is a labelled scroll region with a caption", /role="region"[^>]*tabindex="0"><table[^>]*><caption>/.test(renderHistory([{ at: 1, kind: "quarantine" }])));

  // #359 WORKFLOW_STATES and TRANSITIONS (worker/lib/chain/enrollment.js on #359).
  const WORKFLOW_STATES = ["registered", "verifying", "verification_failed", "shadow", "canary", "serving", "quarantined", "retired"];
  const glossary = JSON.parse(fs.readFileSync(new URL("./fixtures/node-ops/health-glossary.json", import.meta.url), "utf8"));
  const glossStates = Object.keys(glossary.codes).filter((k) => k.startsWith("state_")).map((k) => k.slice(6));
  check("S08-059: every #359 workflow state has a label, and none falls back to 'Unknown state'",
    WORKFLOW_STATES.every((st) => STATE_LABELS[st] && stateLabel(st) !== "Unknown state") && Object.keys(STATE_LABELS).length === WORKFLOW_STATES.length && stateLabel("bogus") === "Unknown state");
  check("S08-059: where #427's glossary words a state, the view uses that exact wording",
    glossStates.length > 0 && glossStates.every((st) => STATE_LABELS[st] === glossary.codes["state_" + st]), glossStates);
  const missing = WORKFLOW_STATES.filter((st) => !glossStates.includes(st));
  check("S08-059: the states #427's glossary lacks are exactly the recorded list (canary, serving, verification_failed)",
    missing.join() === "verification_failed,canary,serving" && glossStates.every((st) => WORKFLOW_STATES.includes(st)), missing);

  check("S08-060: every #359 workflow state names what can happen next", WORKFLOW_STATES.every((st) => typeof NEXT_BY_STATE[st] === "string" && NEXT_BY_STATE[st].length > 10));
  const inv = renderTransitionDenied(409, { success: false, error: "invalid_transition", detail: { from: "shadow", kind: "increase" } });
  check("S08-060: a refused transition says which state refused it and what can happen next",
    inv.includes('data-denied="invalid_transition"') && inv.includes("while the endpoint is shadow") && inv.includes(NEXT_BY_STATE.shadow) && /role="alert"/.test(inv));
  const self = renderTransitionDenied(403, { error: "approver_is_registrant" });
  const stale = renderTransitionDenied(409, { error: "shadow_report_stale", detail: { report: "r1" } });
  check("S08-060: approver-is-registrant and a stale shadow report each name their next step",
    self.includes("another approver") && stale.includes("run a new shadow comparison"));
  const hBase = fromEnrollmentList({ endpoints: [{ id: "A1", provider_id: "p", owner_class: "designated_owner", state: "canary", traffic_bps: 100, last_verification: "pass" }, { id: "B1", provider_id: "q", owner_class: "third_party", state: "serving", traffic_bps: 10000, last_verification: "pass" }] });
  const merged = withHealth(hBase, [{ endpoint_id: "A1", health: "unhealthy", reasons: ["probe_failed:unavailable"], metrics: { fallback: { state: "failed_over_from" }, last_verified: { number: 24, hash: "0x" + "ab".repeat(32) } } }]);
  check("#244: withHealth copies #209 health, reasons in words, fallback state and last verified block; a row without health stays unknown",
    merged.rows[0].fallback_state === "failed_over_from" && merged.rows[0].dimensions.transport === "disconnected" && merged.rows[0].health_text[0] === "Last health probe failed (unavailable)" &&
    merged.rows[0].last_verified_block === 24 && merged.rows[1] === hBase.rows[1] && merged.rows[1].fallback_state === null, merged.rows);
  const selfFb = renderTransitionDenied(403, { error: "approver_started_verification" });
  check("#244: a failback refused because the approver restarted verification says so and names the next step",
    selfFb.includes('data-denied="approver_started_verification"') && selfFb.includes("restarted verification") && selfFb.includes("another approver"), selfFb);
  const evil = renderTransitionDenied(409, { error: "invalid_transition", detail: { from: '<img src=x onerror=alert(1)>' }, message: LEAK });
  const unknown = renderTransitionDenied(409, { error: "db_exploded", message: LEAK });
  check("S08-060: an unknown state or code is never echoed; the fallback says nothing changed",
    !/<img/i.test(evil) && !evil.includes(LEAK) && evil.includes("reload") && unknown.includes('data-denied="other"') && unknown.includes("Nothing has changed") && !unknown.includes("db_exploded"));
  check("S08-060: a role denial, step-up and session end still go to the gate (a denial reveals nothing)",
    renderTransitionDenied(403, { error: "forbidden" }).includes('data-gate="not_found"') && renderTransitionDenied(403, { error: "step_up_required" }).includes('data-gate="step_up_expired"') && renderTransitionDenied(401).includes('data-gate="reauth"'));
  check("S08-060: denial renderings hold no control (the view stays read-only)", [inv, self, stale, unknown].every((h) => !CONTROL.test(h)));
}

// ---- the list: what needs a look first ------------------------------------------------------
{
  const states = ["registered", "serving", "quarantined", "registered", "no_such_state", "verification_failed", "canary"];
  const html = renderFleet(fromEnrollmentList({ endpoints: states.map((state, i) => ({ id: "e" + i, provider_id: "p", owner_class: "third_party", state })) }));
  const order = [...html.matchAll(/<tr data-endpoint="(\w+)"/g)].map((m) => m[1]);
  check("list: quarantined and failed first, then an unknown state, then changes on their way, then the normal ones in the given order", order.join() === "e2,e5,e4,e6,e1,e0,e3", order);
  check("list: one line counts every state, and the counts add up", html.includes("7 endpoints · 1 quarantined · 1 verification failed · 1 unknown state · 1 canary · 1 serving · 2 registered, not verified"), (/ds-nodes__summary">([^<]*)/.exec(html) || [])[1]);
  check("list: a quarantined node has a mark of its own with the word in it, an ordinary one has not",
    /data-enrollment="quarantined"><span class="pill pill--node-bad">Quarantined</.test(html) && (html.match(/pill--node-bad/g) || []).length === 2 && /data-enrollment="registered"><span class="pill pill--node-plain">Registered, not verified</.test(html));
  const heads = [...html.matchAll(/<th scope="col">([^<]*)</g)].map((m) => m[1]);
  check("list: endpoint, enrollment and health are the first columns; every row has a cell for each column", heads.slice(0, 3).join() === "Endpoint,Enrollment,Health" && heads.length === 10 && (html.match(/<td/g) || []).length === 9 * states.length, heads);
  const plain = renderFleet({ rows: [{ endpoint_id: "a", dimensions: {} }, { endpoint_id: "b", dimensions: {} }] });
  check("list: without enrollment states no state is counted or claimed", plain.includes('ds-nodes__summary">2 endpoints<') && !/Enrollment/.test(plain));
  const css = fs.readFileSync(new URL("../assets/css/admin.css", import.meta.url), "utf8");
  check("list: each mark but the plain one has a colour in the console's styles", ["bad", "wait", "ok"].every((k) => new RegExp("\\.pill--node-" + k + "\\s*\\{ color:").test(css)));
}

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
