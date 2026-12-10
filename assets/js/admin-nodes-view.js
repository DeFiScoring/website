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

function word(v, unknown = "Unknown") {
  if (v === null || v === undefined || v === "") return unknown;
  return String(v).replace(/_/g, " ");
}
function pill(kind, label) {
  return `<span class="pill pill--${e(String(kind || "unknown").replace(/[^a-z0-9_-]/gi, ""))}">${e(label)}</span>`;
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

/** Gate states. status: an HTTP status or one of the named gates. */
export function renderGate(status) {
  const gates = {
    identity_unverified: ["Identity not verified", "This deployment has not verified its control-plane identity. Node data is not shown until it does."],
    step_up_expired: ["Step-up expired", "Confirm again to continue. Read-only pages do not need step-up."],
    unavailable: ["Service unavailable", "Node data could not be loaded. Nothing has changed."],
    not_found: ["Not found", "There is nothing here."],
  };
  let key = status;
  if (status === 401 || status === 403 || status === 404) key = "not_found";
  else if (typeof status === "number") key = "unavailable";
  const [title, msg] = gates[key] || gates.unavailable;
  return `<section class="ds-nodes__gate" data-gate="${e(key)}"><h2>${e(title)}</h2><p>${e(msg)}</p></section>`;
}

function dimensionsCells(d = {}) {
  return Object.keys(DIMENSION_LABELS).map((k) => `<td data-dim="${e(k)}">${pill(d[k], word(d[k]))}</td>`).join("");
}

export function renderFleet(input) {
  const p = redact(input);
  if (!p || p.denied) return renderGate("not_found");
  const rows = p.rows || [];
  const owners = rows.filter((r) => r.owner_class === "designated_owner");
  const ownerNote = owners.length
    ? ""
    : `<p class="ds-nodes__empty" data-state="no_owner_nodes">No owner nodes are enrolled. Managed sources are serving. This is a healthy state.</p>`;
  const head = `<tr><th scope="col">Endpoint</th><th scope="col">Source</th>${Object.values(DIMENSION_LABELS).map((l) => `<th scope="col">${e(l)}</th>`).join("")}<th scope="col">Health</th><th scope="col">Last verified</th><th scope="col">Fallback</th></tr>`;
  const body = rows.map((r) => {
    const cls = r.is_simulator ? "simulator" : r.owner_class;
    const sim = r.is_simulator ? ` ${pill("simulator", "Simulator: not eligible in production")}` : "";
    const health = (r.health_text && r.health_text.length ? r.health_text : [word(r.health)]).map(e).join("<br>");
    const elig = r.eligibility_text && r.eligibility_text.length ? `<br><small>${r.eligibility_text.map(e).join("<br>")}</small>` : "";
    return `<tr data-endpoint="${e(r.endpoint_id)}"><th scope="row">${e(r.endpoint_id)}</th><td>${e(r.provider_id)} · ${e(OWNER_CLASS[cls] || word(cls))}${sim}</td>${dimensionsCells(r.dimensions)}<td>${pill(r.health, word(r.health))}<br><small>${health}</small>${elig}</td><td>${e(r.last_verified_text || (r.last_verified_block == null ? "Unknown: not verified yet" : `Block ${r.last_verified_block}`))}</td><td>${e(word(r.fallback_state))}</td></tr>`;
  }).join("");
  const table = rows.length
    ? `<div class="ds-admin__table-wrap"><table class="ds-admin__table ds-nodes__fleet"><thead>${head}</thead><tbody>${body}</tbody></table></div>`
    : `<p class="ds-nodes__empty" data-state="no_endpoints">No endpoints are registered.</p>`;
  const status = p.effective_status && p.effective_status !== "as_desired"
    ? `<p class="ds-nodes__warn" data-state="${e(p.effective_status)}">Effective configuration: ${e(word(p.effective_status))}.</p>` : "";
  return `<section class="ds-nodes" data-screen="fleet"><h2>Blockchain nodes</h2>${readOnlyNote(p)}${status}${ownerNote}${table}</section>`;
}

export function renderNodeDetail(input, { history = null } = {}) {
  const p = redact(input);
  if (!p || p.denied || !p.endpoint_id) return renderGate("not_found");
  const dims = Object.entries(DIMENSION_LABELS).map(([k, l]) => `<div><dt>${e(l)}</dt><dd>${pill(p.dimensions?.[k], word(p.dimensions?.[k]))}</dd></div>`).join("");
  const health = (p.health_text || []).map((t) => `<li>${e(t)}</li>`).join("") || `<li>${e(word(p.health))}</li>`;
  const elig = (p.eligibility_text || []).map((t) => `<li>${e(t)}</li>`).join("");
  const showActions = p.role !== "auditor" && !(p.width === "390" || p.width === 390);
  return `<section class="ds-nodes" data-screen="node_detail" data-endpoint="${e(p.endpoint_id)}">
<h2>${e(p.endpoint_id)} <small>${e(p.provider_id)} · ${e(OWNER_CLASS[p.is_simulator ? "simulator" : p.owner_class] || word(p.owner_class))}</small></h2>${readOnlyNote(p)}
<dl class="ds-nodes__dims">${dims}</dl>
<h3>Health</h3><ul>${health}</ul>${elig ? `<h3>Routing eligibility</h3><ul>${elig}</ul>` : ""}
<p>Last verified: ${e(p.last_verified_text || (p.last_verified_block == null ? "Unknown: not verified yet" : `Block ${p.last_verified_block}`))} · Fallback: ${e(word(p.fallback_state))}</p>
${p.note ? `<p class="ds-nodes__note">${e(p.note)}</p>` : ""}${showActions ? actionsText(p.actions) : ""}${history ? renderHistory(history) : ""}</section>`;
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
<p>Freshness: ${e(word(f.status))} · ${e(block)}${f.fallback_note ? ` · ${e(f.fallback_note)}` : ""}</p></section>`;
}

function when(t) {
  if (typeof t !== "number" || !Number.isFinite(t)) return t == null ? "" : String(t);
  return new Date(t > 1e12 ? t : t * 1000).toISOString().replace(".000Z", "Z");
}

/** Audit history rows from GET /api/admin/nodes/{id} (#359 history). */
export function renderHistory(rows) {
  const list = redact(rows || []);
  if (!list.length) return `<section class="ds-nodes__history" data-screen="history"><h3>History</h3><p>No recorded changes.</p></section>`;
  const body = list.map((h) => `<tr><td>${e(when(h.at ?? h.created_at))}</td><td>${e(word(h.kind))}</td><td>${e(word(h.from_state, "—"))} → ${e(word(h.to_state, "—"))}</td><td>${e(h.actor_id || "")}</td><td>${e(h.reason || "")}</td><td>${e(h.evidence_ref || "")}</td></tr>`).join("");
  return `<section class="ds-nodes__history" data-screen="history"><h3>History</h3><div class="ds-admin__table-wrap"><table class="ds-admin__table"><thead><tr><th scope="col">When</th><th scope="col">Change</th><th scope="col">State</th><th scope="col">By</th><th scope="col">Reason</th><th scope="col">Evidence</th></tr></thead><tbody>${body}</tbody></table></div></section>`;
}

/** Map the #359 GET /api/admin/nodes list into the fleet shape. Unknown dimensions stay unknown. */
export function fromEnrollmentList(json, { role = null } = {}) {
  const rows = (json?.endpoints || []).map((r) => ({
    endpoint_id: r.id,
    provider_id: r.provider_id,
    owner_class: r.owner_class || null,
    is_simulator: false,
    dimensions: {
      transport: null,
      chain_verification: r.last_verification === "pass" ? "verified" : r.last_verification === "fail" ? "failed" : null,
      routing_eligibility: null,
      scoring_source: r.state === "serving" || r.state === "canary" ? (r.traffic_bps > 0 ? "serving" : "standby") : r.state === "shadow" ? "shadow" : "not_serving",
    },
    health: null,
    health_text: ["Unknown: no health data in this view"],
    eligibility_text: [`Enrollment: ${word(r.state)}`],
    last_verified_block: null,
    last_verified_text: r.last_verified_at ? `Verified at ${r.last_verified_at}` : "Unknown: not verified yet",
    fallback_state: null,
  }));
  return { screen: "fleet", role, read_only: true, rows };
}

/** Map the #359 GET /api/admin/nodes/{id} response into the node-detail shape. */
export function fromEnrollmentDetail(json, { role = null, width = "desktop" } = {}) {
  const ep = json?.endpoint || {};
  const v = ep.last_verified_block;
  return {
    screen: "node_detail", role, width,
    endpoint_id: ep.id, provider_id: ep.provider_id, owner_class: ep.owner_class || null, is_simulator: false,
    dimensions: fromEnrollmentList({ endpoints: [{ ...ep, last_verification: v ? (v.passed ? "pass" : "fail") : null }] }).rows[0].dimensions,
    health: null,
    health_text: ["Unknown: no health data in this view"],
    eligibility_text: [`Enrollment: ${word(ep.state)}`, `Allocation: ${ep.traffic_bps == null ? "Unknown" : (ep.traffic_bps / 100) + "%"}`],
    last_verified_block: v ? v.number : null,
    last_verified_text: v ? `Block ${v.number}${v.passed ? "" : " (failed)"}` : "Unknown: not verified yet",
    fallback_state: null,
    actions: [],
  };
}
