/* DeFiScoring – Admin: read-only Blockchain nodes view (#244)
 *
 * Pure renderers. Each takes a payload and returns an HTML string, and none of
 * them renders a control that changes anything. The payload shapes are Session
 * 13's #427 operator payloads, built from the real modules (#204, #208, #209,
 * #258, #292, #359). They also accept the #359 GET /api/admin/nodes list
 * through fromEnrollmentList().
 *
 * Rules the renderers keep (asserted in test/admin-nodes-view.mjs):
 *   - All text is escaped. Nothing in a payload is trusted as markup.
 *   - Read-only for every role: no <button>, <form>, <input> or <select>.
 *     Available actions are listed as text only, for roles that hold them.
 *   - A withheld or unknown value is worded, never shown as 0.
 *   - Health, verification, eligibility and serving are separate cells, never
 *     merged into one colour.
 *   - Role denied reads "Not found", never a sign-in prompt.
 *   - Credentials are shown by reference only. Fields that look like secrets
 *     are dropped before rendering.
 *   - An empty owner-node list is a healthy state, not an error.
 */

// data-table.js (#535) owns the markup of new tables; imported for its global.
import "./data-table.js";

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const e = escapeHtml;

const SECRET_KEY = /(secret|token|password|api[_-]?key|private[_-]?key|authorization|bearer|cookie|url)$/i;

/** Drop fields that could carry a credential or a raw endpoint URL. Keeps *_ref fields. */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/_ref$/i.test(k)) { out[k] = v; continue; }
      if (SECRET_KEY.test(k)) continue;
      out[k] = redact(v);
    }
    return out;
  }
  return value;
}

const DIMENSION_LABELS = {
  transport: "Connection",
  chain_verification: "Chain verification",
  routing_eligibility: "Routing eligibility",
  scoring_source: "Scoring source",
};
const OWNER_CLASS = { designated_owner: "Owner node", third_party: "Managed provider", simulator: "Simulator" };
// Where an endpoint runs (S08-083): provider_endpoints.hosting, migration 0038
// (#461, on main). A NULL value is stated as not recorded, never guessed.
const HOSTING = { on_prem: "On-premises node", private_vm: "Private VM", external_rpc: "External hosted RPC" };
export function hostingLabel(h) { return HOSTING[h] || "Hosting not recorded"; }
// Dimension values with their own wording; anything else reads as the code.
const VALUE_LABELS = { wrong_network: "Wrong network", unverified: "Not verified", not_serving: "Not serving" };
function valueLabel(v) { return VALUE_LABELS[v] || word(v); }
// #359 workflow states. The first five use #427's glossary wording (state_*);
// the glossary has no entry for the last three, so this view words them (S08-059).
export const STATE_LABELS = Object.freeze({
  registered: "Registered, not verified",
  verifying: "Verification in progress",
  shadow: "Shadow: compared, never served",
  quarantined: "Quarantined",
  retired: "Retired",
  verification_failed: "Verification failed",
  canary: "Canary: serving a small allocation",
  serving: "Serving",
});
export function stateLabel(st) { return STATE_LABELS[st] || "Unknown state"; }
const WRONG_NETWORK_TEXT = "Wrong network: the node reports a different chain";

function word(v, unknown = "Unknown") {
  if (v === null || v === undefined || v === "") return unknown;
  return String(v).replace(/_/g, " ");
}
function pill(kind, label) {
  return `<span class="pill pill--${e(String(kind || "unknown").replace(/[^a-z0-9_-]/gi, ""))}">${e(label)}</span>`;
}
// How a list treats an enrollment state: what needs a look first, then what is
// on its way, then the normal states. The mark never stands without its word.
const STATE_KIND = { quarantined: "bad", verification_failed: "bad", verifying: "wait", canary: "wait", shadow: "wait", serving: "ok", registered: "plain", retired: "plain" };
const STATE_ORDER = ["quarantined", "verification_failed", "", "verifying", "canary", "shadow", "serving", "registered", "retired"];
const stateRank = (st) => STATE_ORDER.indexOf(STATE_LABELS[st] ? st : "");
/** "34 endpoints · 1 quarantined · 33 registered, not verified"; states only where every row reports one. */
export function fleetSummary(rows) {
  const total = `${rows.length} endpoint${rows.length === 1 ? "" : "s"}`;
  if (!rows.length || rows.some((r) => !r.enrollment_state)) return total;
  const n = new Map();
  for (const r of rows) { const l = stateLabel(r.enrollment_state).replace(/:.*/, "").toLowerCase(); n.set(l, (n.get(l) || 0) + 1); }
  return [total, ...[...n].map(([l, k]) => `${k} ${l}`)].join(" · ");
}

function readOnlyNote(payload) {
  if (payload.role === "auditor") return `<p class="ds-nodes__note" role="note">Auditor view: you can inspect but not change.</p>`;
  if (payload.width === "390" || payload.width === 390) return `<p class="ds-nodes__note" role="note">Triage view: read-only. Changes are made from a desktop session.</p>`;
  return `<p class="ds-nodes__note" role="note">Read-only view. Changes go through the audited node actions.</p>`;
}
function actionsText(actions) {
  if (!actions || !actions.length) return "";
  const items = actions.map((a) => `<li>${e(word(a.action))} <span class="ds-nodes__perm">(${e(a.permission)}${a.step_up ? ", step-up" : ""})</span></li>`).join("");
  return `<section class="ds-nodes__actions" aria-label="Actions your role holds"><h3>Actions your role holds</h3><p>Listed for reference. This view does not perform them.</p><ul>${items}</ul></section>`;
}

/** Error codes a gate may act on. Anything else from the server is never shown. */
const KNOWN_CODES = new Set(["step_up_required", "step_up_expired", "identity_unverified", "identity_link_required", "identity_link_expired",
  "not_admin", "forbidden", "no_role", "unknown_action", "not_found", "criteria_missing", "criteria_invalid_ladder"]);
export function errorCode(body) {
  const c = body && typeof body === "object" ? body.error : null;
  return typeof c === "string" && KNOWN_CODES.has(c) ? c : null;
}

/**
 * Gate states. `status` is an HTTP status or a gate name; `body` the parsed
 * error body, if any. Only whitelisted codes are read; server text is never
 * echoed. 401 means the session ended (or there never was one: sign in, nothing about roles);
 * 403 and 404 read "Not found" so a role denial reveals nothing, except the
 * step-up and identity gates, which a signed-in operator can act on.
 */
export function renderGate(status, body = null) {
  const gates = {
    reauth: ["Sign in required", "You are not signed in, or your session has ended. Nothing has changed. After you sign in you come back here.", { href: "/account/?next=%2Fadmin%2F", text: "Sign in" }],
    identity_unverified: ["Identity not verified", "Node data is not shown until the identity check passes.", null],
    step_up_expired: ["Step-up expired", "Confirm again to continue. Read-only pages do not need step-up.", null],
    unavailable: ["Service unavailable", "Node data could not be loaded. Nothing has changed.", null],
    // S08-N23: #359 answers 503 criteria_missing / criteria_invalid_ladder when the
    // chain's enrollment criteria are absent or invalid. Retrying will not help.
    not_configured: ["Not configured", "Enrollment criteria for this chain are not set up, so this cannot proceed. Nothing has changed, and retrying will not help until they are configured.", null],
    not_found: ["Not found", "There is nothing here.", null],
  };
  const code = errorCode(body);
  let key = status;
  if (status === 401) key = "reauth";
  else if (status === 403 && (code === "step_up_required" || code === "step_up_expired")) key = "step_up_expired";
  else if (status === 403 && code && code.startsWith("identity_")) key = "identity_unverified";
  else if (status === 403 || status === 404) key = "not_found";
  else if (status === 503 && (code === "criteria_missing" || code === "criteria_invalid_ladder")) key = "not_configured";
  else if (typeof status === "number") key = "unavailable";
  const [title, msg, link] = gates[key] || gates.unavailable;
  const a = link ? `<p><a data-sign-in href="${e(link.href)}">${e(link.text)}</a></p>` : "";
  return `<section class="ds-nodes__gate" data-gate="${e(gates[key] ? key : "unavailable")}"><h2>${e(title)}</h2><p>${e(msg)}</p>${a}</section>`;
}

// What can happen next from each #359 workflow state (WORKFLOW_STATES / TRANSITIONS).
export const NEXT_BY_STATE = Object.freeze({
  registered: "Next: start verification.",
  verifying: "Next: wait for the verification result.",
  verification_failed: "Next: fix the endpoint, then start verification again, or retire it.",
  shadow: "Next: a passing shadow comparison, then canary approval by someone other than the registrant.",
  canary: "Next: increase the allocation, roll it back, or quarantine it.",
  serving: "Next: increase the allocation, roll it back, or quarantine it.",
  quarantined: "Next: start verification again, or retire it.",
  retired: "Nothing further: a retired endpoint is kept in history only.",
});
const DENIED_TEXT = {
  approver_is_registrant: ["The registrant cannot approve this endpoint", "Next: ask another approver who holds traffic allocation."],
  approver_started_verification: ["Whoever restarted verification cannot approve the failback", "Next: ask another approver who holds traffic allocation."],
  at_top_of_ladder: ["The endpoint already has its full allocation", "Next: nothing to increase."],
  not_routable: ["The endpoint is not routable for its capability", "Next: check verification and declared capabilities below."],
  no_shadow_report: ["No shadow comparison has run", "Next: run a shadow comparison against the reference source."],
  shadow_report_failed: ["The latest shadow comparison failed", "Next: fix the endpoint and run a new shadow comparison."],
  shadow_report_stale: ["The latest passing shadow comparison is too old", "Next: run a new shadow comparison."],
  version_conflict: ["Someone else changed this endpoint first", "Next: reload and review the current state before trying again."],
  reference_unavailable: ["The reference source is unavailable", "Next: try again when a reference source is healthy. Nothing has changed."],
};
/**
 * A refused node action (#359 409/403 body) rendered as what was refused and
 * what can happen next (S08-060). Only known codes and known states are read;
 * server text is never echoed. Gates (401, step-up, identity, role) take
 * precedence and go through renderGate.
 */
export function renderTransitionDenied(status, body = null) {
  const code = body && typeof body.error === "string" ? body.error : null;
  if (status === 401 || code === "step_up_required" || code === "step_up_expired" || (code && code.startsWith("identity_")) || code === "forbidden" || status === 404) {
    return renderGate(status, body);
  }
  let title, next;
  if (code === "invalid_transition") {
    const from = body.detail && typeof body.detail.from === "string" && NEXT_BY_STATE[body.detail.from] ? body.detail.from : null;
    title = from ? `Not available while the endpoint is ${word(from)}` : "Not available in the endpoint's current state";
    next = from ? NEXT_BY_STATE[from] : "Next: reload to see the current state.";
  } else if (code && DENIED_TEXT[code]) [title, next] = DENIED_TEXT[code];
  else { title = "The change was not made"; next = "Next: reload to see the current state. Nothing has changed."; }
  return `<section class="ds-nodes__denied" data-denied="${e(code && (DENIED_TEXT[code] || code === "invalid_transition") ? code : "other")}" role="alert"><h3>${e(title)}</h3><p>${e(next)}</p></section>`;
}

/**
 * Audit receipts for one target from GET /api/admin/audit?target=<id>&verify=1
 * (#357): each change with its position in the tamper-evident hash chain, and
 * the server's verification of that chain. Before/after snapshots are not
 * shown here. The receipt is hash-chained, not signed: it says so.
 */
const CHAIN_PROBLEMS = new Set(["missing", "edited", "broken_link"]);
export function renderAuditReceipts(input) {
  const p = redact(input || {});
  const rows = (p.entries || []).map((r) => {
    const pos = r.chain_seq != null ? `#${e(r.chain_seq)}` : "not recorded in the chain";
    return `<tr data-seq="${e(r.chain_seq ?? "")}"><td>${e(when(r.created_at))}</td><td>${e(word(r.action))}</td><td>${e(r.actor_id || "")}${r.actor_role ? ` <small>(${e(word(r.actor_role))})</small>` : ""}</td><td>${e(word(r.outcome, "—"))}</td><td>${e(r.reason || "")}</td><td>${pos}</td></tr>`;
  }).join("");
  let banner;
  const c = p.chain;
  if (!c) banner = `<p class="ds-nodes__note" data-chain="unverified">Chain not verified in this view.</p>`;
  else if (c.ok) banner = `<p class="ds-nodes__note" data-chain="ok">Audit chain verified by the server: ${e(c.checked)} rows, no gaps or edits. Receipts are hash-chained, not signed.</p>`;
  else {
    const kinds = {};
    for (const x of c.problems || []) { const k = CHAIN_PROBLEMS.has(x && x.kind) ? x.kind : "other"; kinds[k] = (kinds[k] || 0) + 1; }
    banner = `<p class="ds-nodes__warn" data-chain="problems">Audit chain verification found problems: ${Object.entries(kinds).map(([k, n]) => `${e(n)} ${e(word(k))}`).join(", ")}. Treat these receipts as unconfirmed and report it privately.</p>`;
  }
  const table = rows
    ? `<div class="ds-admin__table-wrap"><table class="ds-admin__table"><thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">By</th><th scope="col">Outcome</th><th scope="col">Reason</th><th scope="col">Chain position</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p>No audit entries for this target.</p>`;
  return `<section class="ds-nodes__receipts" data-screen="receipts"><h3>Audit receipts</h3>${banner}${table}</section>`;
}

function dimensionsCells(d = {}) {
  return Object.keys(DIMENSION_LABELS).map((k) => `<td data-dim="${e(k)}">${pill(d[k], valueLabel(d[k]))}</td>`).join("");
}

function shortHash(h) { const x = String(h); return x.length > 18 ? x.slice(0, 10) + "…" + x.slice(-6) : x; }

/**
 * Routing revision in force and the one the router reports serving (S08-085).
 * The two are compared, never merged: a router that has not reported, or still
 * serves an older revision, is said so.
 */
function revisionLine(p) {
  const cur = p.revision && p.revision.id ? String(p.revision.id) : null;
  const obs = p.observed_revision && p.observed_revision.id ? String(p.observed_revision.id) : null;
  if (!cur && !obs) return "";
  const curText = cur ? `Current routing revision: ${shortHash(cur)}` : "Current routing revision: Unknown";
  let obsText, state;
  if (!obs) { obsText = "Router has not reported which revision it serves"; state = "unreported"; }
  else if (obs === cur) { obsText = "Router reports serving this revision"; state = "in_sync"; }
  else { obsText = `Router reports serving ${shortHash(obs)}: the current revision is not applied there yet`; state = "behind"; }
  return `<p class="ds-nodes__revision" data-revision="${state}">${e(curText)} · ${e(obsText)}</p>`;
}

export function renderFleet(input) {
  const p = redact(input);
  if (!p || p.denied) return renderGate("not_found");
  const rows = [...(p.rows || [])].sort((a, b) => (a.enrollment_state && b.enrollment_state ? stateRank(a.enrollment_state) - stateRank(b.enrollment_state) : 0));
  const enrolled = rows.some((r) => r.enrollment_state);
  const owners = rows.filter((r) => r.owner_class === "designated_owner");
  // S08-32: zero owner nodes is healthy only while a managed source is reported
  // serving. Without that telemetry the view says it cannot confirm serving,
  // and with no endpoints at all it makes no claim (no_endpoints says so).
  // Only an explicit third_party row counts as managed; a row whose owner class
  // is not recorded may be an owner node, so no zero-owner claim is made then.
  const unknownClass = rows.filter((r) => !r.is_simulator && !r.owner_class);
  const managedServing = rows.some((r) => r.owner_class === "third_party" && !r.is_simulator && r.dimensions?.scoring_source === "serving");
  const ownerNote = owners.length || !rows.length
    ? ""
    : unknownClass.length
      ? `<p class="ds-nodes__note" data-state="owner_class_not_recorded">Owner or managed status is not recorded for ${unknownClass.length} endpoint${unknownClass.length === 1 ? "" : "s"}, so this page does not say whether owner nodes are enrolled.</p>`
      : managedServing
      ? `<p class="ds-nodes__empty" data-state="no_owner_nodes">No owner nodes are enrolled. Managed sources are serving. This is a healthy state.</p>`
      : `<p class="ds-nodes__warn" data-state="no_owner_nodes_telemetry_unavailable" role="status">No owner nodes are enrolled, and managed provider telemetry does not show a serving source, so this page cannot confirm scoring is served.</p>`;
  const head = `<tr><th scope="col">Endpoint</th>${enrolled ? `<th scope="col">Enrollment</th>` : ""}<th scope="col">Health</th><th scope="col">Source</th>${Object.values(DIMENSION_LABELS).map((l) => `<th scope="col">${e(l)}</th>`).join("")}<th scope="col">Last verified</th><th scope="col">Fallback</th></tr>`;
  const body = rows.map((r) => {
    const cls = r.is_simulator ? "simulator" : r.owner_class;
    const sim = r.is_simulator ? ` ${pill("simulator", "Simulator: not eligible in production")}` : "";
    const health = (r.health_text && r.health_text.length ? r.health_text : [word(r.health)]).map(e).join("<br>");
    const state = r.enrollment_state, notes = (r.eligibility_text || []).filter((t) => !enrolled || t !== `Enrollment: ${stateLabel(state)}`);
    const enrollment = enrolled ? `<td data-enrollment="${e(STATE_LABELS[state] ? state : "unknown")}">${pill("node-" + (STATE_KIND[state] || "wait"), stateLabel(state))}</td>` : "";
    const elig = notes.length ? `<br><small>${notes.map(e).join("<br>")}</small>` : "";
    return `<tr data-endpoint="${e(r.endpoint_id)}"><th scope="row">${e(r.endpoint_id)}</th>${enrollment}<td>${pill(r.health, word(r.health))}<br><small>${health}</small>${elig}</td><td>${e(r.provider_id)} · ${e(OWNER_CLASS[cls] || word(cls))}<br><small data-hosting="${e(HOSTING[r.hosting] ? r.hosting : "not_recorded")}">${e(hostingLabel(r.hosting))}</small>${sim}</td>${dimensionsCells(r.dimensions)}<td>${e(r.last_verified_text || (r.last_verified_block == null ? "Unknown: not verified yet" : `Block ${r.last_verified_block}`))}</td><td>${e(word(r.fallback_state))}</td></tr>`;
  }).join("");
  const table = rows.length
    ? `<div class="ds-admin__table-wrap" role="region" aria-label="Blockchain nodes, scrollable" tabindex="0"><table class="ds-admin__table ds-nodes__fleet"><caption>Endpoints with connection, verification, routing, scoring and health shown separately</caption><thead>${head}</thead><tbody>${body}</tbody></table></div>`
    : `<p class="ds-nodes__empty" data-state="no_endpoints">No endpoints are registered.</p>`;
  const status = p.effective_status && p.effective_status !== "as_desired"
    ? `<p class="ds-nodes__warn" data-state="${e(p.effective_status)}">Effective configuration: ${e(word(p.effective_status))}.</p>` : "";
  return `<section class="ds-nodes" data-screen="fleet"><h2>Blockchain nodes</h2>${rows.length ? `<p class="ds-nodes__summary">${e(fleetSummary(rows))}</p>` : ""}${readOnlyNote(p)}${revisionLine(p)}${status}${ownerNote}${table}${healthTable(p)}</section>`;
}

// S08-33/37: what actually serves, stated only from reported fields. #427's
// payload does not carry read capability, health age, site or replica yet;
// each absent fact reads "not reported", never a guessed value.
function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 60e3) return `${Math.round(ms / 1e3)} s ago`;
  if (ms < 3600e3) return `${Math.round(ms / 60e3)} min ago`;
  return `${Math.round(ms / 3600e3)} h ago`;
}
export function servingFacts(p) {
  const rows = [
    ["Read capability", p.read_class ? word(p.read_class) : "Not reported"],
    ["Health checked", ageText(p.health_age_ms) || "Age not reported"],
    ["Last verified block", p.last_verified_block == null ? "Unknown: not verified yet" : `Block ${p.last_verified_block}`],
    ["Site", p.site || "Not reported"],
    ["Replica", p.replica || "Not reported"],
  ];
  return `<dl class="ds-nodes__facts" data-facts="serving">${rows.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join("")}</dl>`;
}

export function renderNodeDetail(input, { history = null } = {}) {
  const p = redact(input);
  if (!p || p.denied || !p.endpoint_id) return renderGate("not_found");
  const dims = Object.entries(DIMENSION_LABELS).map(([k, l]) => `<div><dt>${e(l)}</dt><dd>${pill(p.dimensions?.[k], valueLabel(p.dimensions?.[k]))}</dd></div>`).join("");
  const wrongNet = p.dimensions?.chain_verification === "wrong_network"
    ? `<p class="ds-nodes__warn" data-state="wrong_network" role="status">${e(WRONG_NETWORK_TEXT)}. Its answers are not compared or served.</p>` : "";
  const health = (p.health_text || []).map((t) => `<li>${e(t)}</li>`).join("") || `<li>${e(word(p.health))}</li>`;
  const elig = (p.eligibility_text || []).map((t) => `<li>${e(t)}</li>`).join("");
  const showActions = p.role !== "auditor" && !(p.width === "390" || p.width === 390);
  return `<section class="ds-nodes" data-screen="node_detail" data-endpoint="${e(p.endpoint_id)}">
<h2>${e(p.endpoint_id)} <small>${e(p.provider_id)} · ${e(OWNER_CLASS[p.is_simulator ? "simulator" : p.owner_class] || word(p.owner_class))} · ${e(hostingLabel(p.hosting))}</small></h2>${readOnlyNote(p)}${wrongNet}
<dl class="ds-nodes__dims">${dims}</dl>${servingFacts(p)}${revisionLine(p)}
<h3>Health</h3><ul>${health}</ul>${healthDetail(p)}${elig ? `<h3>Routing eligibility</h3><ul>${elig}</ul>` : ""}
<p>Last verified checkpoint: ${e(p.last_verified_text || (p.last_verified_block == null ? "Unknown: not verified yet" : `Block ${p.last_verified_block}`))}${p.last_verified_hash ? ` · <code>${e(shortHash(p.last_verified_hash))}</code>` : ""} · Fallback: ${e(word(p.fallback_state))}</p>
${p.note ? `<p class="ds-nodes__note">${e(p.note)}</p>` : ""}${showActions ? actionsText(p.actions) : ""}${history ? renderHistory(history) : ""}</section>`;
}

// S08-38: link a score input to the exact source snapshot recorded by #388's
// traceInput: revision and content hash, the block read, the verified
// checkpoint, and the intended vs actual endpoint. No record: say so.
export function traceFacts(t) {
  if (!t || typeof t !== "object") return `<p class="ds-nodes__note" data-trace="none">No input trace recorded for this value.</p>`;
  const fell = t.intended_endpoint_id && t.endpoint_id && t.intended_endpoint_id !== t.endpoint_id;
  const rows = [
    ["Served by", `${t.endpoint_id || "Unknown"}${t.endpoint_version != null ? ` v${t.endpoint_version}` : ""}${fell ? ` (intended ${t.intended_endpoint_id}; fell back: ${word(t.fallback_reason)})` : ""}`],
    ["Provider", t.provider_id ? `${t.provider_id}${fell && t.intended_provider_id && t.intended_provider_id !== t.provider_id ? ` (intended ${t.intended_provider_id})` : ""}` : "Not recorded"],
    ["Routing revision", `${t.revision_id || "Unknown"}${t.content_hash ? ` · ${shortHash(t.content_hash)}` : ""}`],
    ["Read at", t.block ? `Block ${t.block.number} · ${shortHash(t.block.hash)}` : "Unknown"],
    ["Verified checkpoint", t.checkpoint ? `Block ${t.checkpoint.number} · ${shortHash(t.checkpoint.hash)}` : "None recorded"],
    ["Read class", word(t.read_class)],
  ];
  return `<h3>Source snapshot</h3><dl class="ds-nodes__facts" data-trace="${fell ? "fallback" : "intended"}">${rows.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join("")}</dl>`;
}

export function renderScoreSource(input) {
  const p = redact(input);
  const f = p.freshness || {};
  let value;
  if (p.status === "withheld" || p.value === null || p.value === undefined) value = `<strong data-value="withheld">Withheld</strong>`;
  else value = `<strong data-value="present">${e(p.value)}</strong>`;
  const block = f.block_number == null ? "Unknown" : `Block ${f.block_number}`;
  const src = p.source ? `<p>Served by ${e(p.source.endpoint_id || p.source)}${p.source.provider_id ? ` (${e(p.source.provider_id)})` : ""}</p>` : "";
  return `<section class="ds-nodes" data-screen="score_source"><h2>Score input source</h2>
<p>${value} · ${e(word(p.status))}</p><p>${e(p.text || "")}</p>${src}
<p>Freshness: ${e(word(f.status))} · ${e(block)}${f.fallback_note ? ` · ${e(f.fallback_note)}` : ""}</p>${traceFacts(p.trace)}</section>`;
}

function when(t) {
  if (typeof t !== "number" || !Number.isFinite(t)) return t == null ? "" : String(t);
  return new Date(t > 1e12 ? t : t * 1000).toISOString().replace(".000Z", "Z");
}

// Stored #209 health, one row per endpoint: the seven metric groups in words.
// A value that is not there reads "Unknown", never 0 or a healthy word.
const LATENCY_LABELS = { head: "Head", block: "Block", state: "State", logs: "Logs", index: "Index", other: "Other" };
const known = (v) => typeof v === "number" && Number.isFinite(v);
const blocks = (v) => (known(v) ? `${v} block${v === 1 ? "" : "s"}` : "Unknown");
const at = (t) => (known(t) ? when(t) : null);
const HEALTH_COLUMNS = ["Last verified", "Lag", "Reorg depth", "p95 latency", "Errors", "Source divergence", "Fallback"];
export function healthFacts(h) {
  const m = (h && h.metrics) || {}, v = m.last_verified, g = m.reorg_depth, x = m.errors, d = m.divergence, f = m.fallback;
  const latency = Object.entries(m.latency || {}).filter(([k, l]) => LATENCY_LABELS[k] && l && known(l.p95_ms)).map(([k, l]) => `${LATENCY_LABELS[k]} ${Math.round(l.p95_ms)} ms`);
  const codes = Object.entries((x && x.by_code) || {}).filter(([, n]) => known(n) && n > 0).map(([c, n]) => `${word(c)} ${n}`);
  const last = d && d.latest;
  return [
    v ? [`Block ${v.number}`, v.hash ? shortHash(v.hash) : "Hash not recorded", at(v.at) || "Time not recorded"] : ["Unknown"],
    m.latency ? [`Head: ${blocks(m.head_lag_blocks)}`, `Finalized: ${blocks(m.finalized_lag_blocks)}`] : ["Unknown"],
    !g ? ["Unknown"] : known(g.max) ? [`Latest: ${blocks(g.latest)}`, `Highest: ${blocks(g.max)}`] : ["None observed"],
    !m.latency ? ["Unknown"] : latency.length ? latency : ["No calls measured"],
    !x || !known(x.requests) || !known(x.total) ? ["Unknown"] : !x.requests ? ["No calls recorded"]
      : [`${x.total} of ${x.requests} calls${known(x.rate) ? ` (${+(x.rate * 100).toFixed(1)}%)` : ""}`, ...codes],
    !d || !known(d.count) ? ["Unknown"] : !d.count ? ["None observed"]
      : [`${d.count} found`, ...(last ? [`Latest at block ${last.block ?? "unknown"}${last.reference_endpoint ? `, against ${last.reference_endpoint}` : ""}`, ...(at(last.at) ? [at(last.at)] : [])] : [])],
    f && f.state ? [word(f.state), at(f.last_switch_at) ? `Last switch ${at(f.last_switch_at)}` : "No switch recorded"] : ["Unknown"],
  ];
}
const lines = (xs) => xs.map(e).join("<br>");
function healthNote(status) {
  if (status === "unavailable") return `<p class="ds-nodes__warn" data-health="unavailable" role="status">Stored health could not be read, so health reads Unknown.</p>`;
  if (status === "not_recorded") return `<p class="ds-nodes__note" data-health="not_recorded">No health measurement is stored, so health reads Unknown.</p>`;
  return "";
}
function healthTable(p) {
  const rows = (p.rows || []).filter((r) => r.health_record);
  if (!rows.length || p.health_status !== "ok") return healthNote(p.health_status);
  return `<h3>Health measurements</h3>${globalThis.DefiTable.html({
    id: "node-health", className: "ds-admin__table ds-nodes__health", rows,
    region: { className: "ds-admin__table-wrap", label: "Health measurements, scrollable" },
    caption: { title: "Last stored measurement of each endpoint. A measurement older than the probe interval reads Unknown." },
    rowAttrs: (r) => ({ "data-health-endpoint": r.endpoint_id }),
    columns: [
      { key: "endpoint_id", label: "Endpoint", rowHeader: true, cell: (r) => e(r.endpoint_id) },
      { key: "health", label: "Health", cell: (r) => `${pill(r.health, word(r.health))}<br><small>${e(checkedText(r))}</small>` },
      ...HEALTH_COLUMNS.map((label, i) => ({ key: `m${i}`, label, cell: (r) => lines(healthFacts(r.health_record)[i]) })),
    ],
  })}`;
}
function checkedText(p) {
  const t = p.health_record && p.health_record.metrics ? at(p.health_record.metrics.probed_at) : null;
  return t ? `Checked ${t}` : "Not checked yet";
}
function healthDetail(p) {
  if (!p.health_record || p.health_status !== "ok") return healthNote(p.health_status);
  const facts = healthFacts(p.health_record).map((x, i) => `<div><dt>${e(HEALTH_COLUMNS[i])}</dt><dd>${lines(x)}</dd></div>`).join("");
  return `<h3>Health measurements</h3><p>${pill(p.health, word(p.health))} ${e(checkedText(p))}. A measurement older than the probe interval reads Unknown.</p><dl class="ds-nodes__facts" data-facts="health">${facts}</dl>`;
}

/** Audit history rows from GET /api/admin/nodes/{id} (#359 history). */
export function renderHistory(rows) {
  const list = redact(rows || []);
  if (!list.length) return `<section class="ds-nodes__history" data-screen="history"><h3>History</h3><p>No recorded changes.</p></section>`;
  const body = list.map((h) => `<tr><td>${e(when(h.at ?? h.created_at))}</td><td>${e(word(h.kind))}</td><td>${e(word(h.from_state, "—"))} → ${e(word(h.to_state, "—"))}</td><td>${e(h.actor_id || "")}</td><td>${e(h.reason || "")}</td><td>${e(h.evidence_ref || "")}</td></tr>`).join("");
  return `<section class="ds-nodes__history" data-screen="history"><h3>History</h3><div class="ds-admin__table-wrap" role="region" aria-label="Endpoint history, scrollable" tabindex="0"><table class="ds-admin__table"><caption>Recorded changes, newest last</caption><thead><tr><th scope="col">When</th><th scope="col">Change</th><th scope="col">State</th><th scope="col">By</th><th scope="col">Reason</th><th scope="col">Evidence</th></tr></thead><tbody>${body}</tbody></table></div></section>`;
}

/** Map the #359 GET /api/admin/nodes list into the fleet shape. Unknown dimensions stay unknown. */
export function fromEnrollmentList(json, { role = null } = {}) {
  const rows = (json?.endpoints || []).map((r) => ({
    endpoint_id: r.id,
    provider_id: r.provider_id,
    owner_class: r.owner_class || null,
    hosting: r.hosting || null,
    is_simulator: false,
    enrollment_state: r.state || "unknown",
    dimensions: {
      transport: null,
      chain_verification: r.last_verification === "pass" ? "verified" : r.last_verification === "fail" ? "failed" : null,
      routing_eligibility: null,
      scoring_source: r.state === "serving" || r.state === "canary" ? (r.traffic_bps > 0 ? "serving" : "standby") : r.state === "shadow" ? "shadow" : "not_serving",
    },
    health: null,
    health_text: ["Unknown: no health data in this view"],
    eligibility_text: [`Enrollment: ${stateLabel(r.state)}`],
    last_verified_block: null,
    last_verified_text: r.last_verified_at ? `Verified at ${r.last_verified_at}` : "Unknown: not verified yet",
    fallback_state: null,
  }));
  return { screen: "fleet", role, read_only: true, rows };
}

// #244 failover rehearsal: the enrollment mappers above carry no health data,
// so health, fallback state and connection read "Unknown". withHealth() merges
// #209 adminHealthView rows (worker/lib/chain/health.js) into a fleet or
// node-detail payload. It copies only fields #209 reports: the health state,
// its reasons in plain words, the fallback state and the last verified block.
// A row with no health record is left unchanged ("Unknown"). An unknown state
// claims no connection: the block it carries was verified before it went stale.
const HEALTH_REASONS = {
  probe_failed: "Last health probe failed",
  quarantined: "Quarantined: takes no traffic",
  stale_or_never_probed: "Not probed recently",
  head_lag: "Behind the chain head",
  finalized_lag: "Behind the finalized block",
  error_rate: "Error rate above its limit",
  divergence: "Disagreed with the reference at a finalized block",
  reorg_depth: "Reorganisation deeper than allowed",
  p95: "Slow answers",
  not_recorded: "No health measurement stored",
  record_unreadable: "The stored measurement could not be read",
  other: "Reason not recognised",
};
function healthReason(r) {
  const [k, d] = String(r).split(":");
  const base = HEALTH_REASONS[k] || word(k);
  return d ? `${base} (${word(d)})` : base;
}
export function withHealth(payload, healthRows) {
  const by = new Map((healthRows || []).map((h) => [h && h.endpoint_id, h]));
  const merge = (r) => {
    const h = by.get(r.endpoint_id);
    if (!h) return r;
    const m = h.metrics || {};
    const reasons = Array.isArray(h.reasons) ? h.reasons : [];
    const probeFailed = reasons.some((x) => String(x).startsWith("probe_failed"));
    const lv = m.last_verified || null;
    return {
      ...r,
      health: h.health || null,
      health_age_ms: h.age_ms ?? r.health_age_ms,
      health_record: h,
      health_text: reasons.length ? reasons.map(healthReason) : [word(h.health)],
      fallback_state: m.fallback ? m.fallback.state : null,
      last_verified_block: lv ? lv.number : r.last_verified_block,
      last_verified_hash: lv && lv.hash ? lv.hash : r.last_verified_hash,
      last_verified_text: lv ? `Block ${lv.number}` : r.last_verified_text,
      dimensions: { ...(r.dimensions || {}), transport: probeFailed ? "disconnected" : lv && h.health !== "unknown" ? "connected" : (r.dimensions || {}).transport ?? null },
    };
  };
  if (!payload) return payload;
  return Array.isArray(payload.rows) ? { ...payload, rows: payload.rows.map(merge) } : merge(payload);
}

/** Merge the `health` part of a node route's answer. A missing or unknown status reads as unavailable. */
export function withStoredHealth(payload, health) {
  const status = health && ["ok", "not_recorded"].includes(health.status) ? health.status : "unavailable";
  return { ...withHealth(payload, status === "unavailable" ? [] : health.rows), health_status: status };
}

/** Map the #359 GET /api/admin/nodes/{id} response into the node-detail shape. */
export function fromEnrollmentDetail(json, { role = null, width = "desktop" } = {}) {
  const ep = json?.endpoint || {};
  const v = ep.last_verified_block;
  return {
    screen: "node_detail", role, width,
    endpoint_id: ep.id, provider_id: ep.provider_id, owner_class: ep.owner_class || null, hosting: ep.hosting || null, is_simulator: false,
    dimensions: fromEnrollmentList({ endpoints: [{ ...ep, last_verification: v ? (v.passed ? "pass" : "fail") : null }] }).rows[0].dimensions,
    health: null,
    health_text: ["Unknown: no health data in this view"],
    eligibility_text: [`Enrollment: ${stateLabel(ep.state)}`, `Allocation: ${ep.traffic_bps == null ? "Unknown" : (ep.traffic_bps / 100) + "%"}`],
    last_verified_block: v ? v.number : null,
    last_verified_hash: v && v.hash ? v.hash : null,
    last_verified_text: v ? `Block ${v.number}${v.passed ? "" : " (failed)"}` : "Unknown: not verified yet",
    fallback_state: null,
    actions: [],
  };
}
