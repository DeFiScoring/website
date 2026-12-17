// assets/js/pro/workspace-app.js
// ----------------------------------------------------------------------------
// The workspace screen (/dashboard/workspace/, behind `pro_shell`):
//   Scope and consent (#816)  scope.js
//   Plan (#817)               plans.js, capabilities.js
//   Admin access (#818/#819)  admin-console.js (CONTROLS_LIVE = false)
//   Recovery (#820)           trust.js
// Synthetic sample data, labelled. No request is made, nothing is enabled.
// ----------------------------------------------------------------------------

import { saveReturn, resumeReturn, switchWorkspace, inviteState, notesFor, consentCenter, draftLocationLabel, currencyOnReturn, dataRightsReceipt, teamRoster, notificationSettings, enterpriseSignInReadiness } from "./scope.js";
import { seatState } from "./plans.js";
import { comparisonRows, reportButton, billingState, requestOnce } from "./plans.js";
import { can } from "./capabilities.js";
import { CONTROLS_LIVE, ADMIN_DESTINATIONS, destinationAccess, sourceCatalog, requestControl, incidentClosure, promoteModel, usageView, supportView } from "./admin-console.js";
import { RECOVERY_STATES, recoveryFor } from "./trust.js";
import { memoryStorage } from "./library.js";
import { esc } from "./export.js";
import { SAMPLE_NOTICE, NOW, CONSENT_RECEIPTS, PLAN_FIXTURES, ADMISSION, ADMIN_ROLES, DELETION_SCENARIOS, TEAM_SAMPLE, RETURN_RATES, SSO_SAMPLE } from "./screen-samples.js";

const $ = (s, r = document) => r.querySelector(s);
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
$("#pw-notice").textContent = SAMPLE_NOTICE;

const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(t, focus = true) {
  for (const x of tabs) { const on = x === t; x.setAttribute("aria-selected", String(on)); x.tabIndex = on ? 0 : -1; document.getElementById(x.getAttribute("aria-controls")).hidden = !on; }
  if (focus) t.focus();
  history.replaceState(null, "", "#" + t.id.replace("tab-", ""));
}
for (const t of tabs) {
  t.addEventListener("click", () => selectTab(t));
  t.addEventListener("keydown", (e) => {
    const i = tabs.indexOf(t);
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); selectTab(tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]); }
    if (e.key === "Home") { e.preventDefault(); selectTab(tabs[0]); }
    if (e.key === "End") { e.preventDefault(); selectTab(tabs[tabs.length - 1]); }
  });
}

/* ---------------- #816 scope and consent ---------------- */
const receipts = JSON.parse(JSON.stringify(CONSENT_RECEIPTS));
const LABEL = { sync: "Sync drafts to your account", client_share: "Share reports with recipients", ai: "Send book data to the assistant", archive: "Archive issued copies" };
const SCENARIOS = {
  interrupted_login: { label: "Sign-in interrupted, then completed", ws: "w1", check: { ok: true } },
  switched_workspace: { label: "Returned in another workspace", ws: "w2", check: { ok: true } },
  removed_reviewer: { label: "Reviewer role removed meanwhile", ws: "w1", check: { ok: false, reason: "role_removed" } },
};
let lastReceipt = null;
async function renderScope() {
  const cc = consentCenter(receipts);
  const results = [];
  for (const [id, s] of Object.entries(SCENARIOS)) {
    const st = memoryStorage({});
    saveReturn(st, { account_id: "a", workspace_id: "w1", path: "/dashboard/reports/?draft=d1", filters: { period: "2026-12" }, focus: "draft-d1", now: NOW });
    results.push({ id, label: s.label, r: await resumeReturn(st, { account_id: "a", workspace_id: s.ws, now: NOW, check: async () => s.check }) });
  }
  const inv = inviteState({ expires_at: "2026-12-01T00:00:00Z" }, { now: NOW });
  const switched = switchWorkspace({ workspace_id: "w1", drafts_cache: 3, preview: {}, staff_notes: [1], ai_state: {}, theme: "dark" }, "w2");
  $("#panel-scope").innerHTML = `
  <h3 class="pr-h3">Returning to where you were</h3>
  <p class="pr-muted">A saved place is restored only after access is checked again.</p>
  <ul class="pr-list">${results.map(({ label, r }) => `<li><strong>${esc(label)}</strong>: ${r.restored ? `restored to ${esc(r.path)} with its filters and focus` : `not restored (${esc((r.reason || "different workspace").replace(/_/g, " "))}); you start from the dashboard`}</li>`).join("")}
  <li><strong>Invitation link</strong>: ${esc(inv.message)}</li>
  <li><strong>Client viewer opening staff notes</strong>: sees ${notesFor("client_viewer", [{ id: "n1" }, { id: "n2" }]).length} of 2 notes; a reviewer sees ${notesFor("reviewer", [{ id: "n1" }, { id: "n2" }]).length}.</li>
  <li><strong>Switching workspace</strong>: keeps only ${esc(Object.keys(switched).sort().join(", "))}. Draft caches, previews, staff notes and assistant state are cleared.</li></ul>
  <h3 class="pr-h3">Where drafts live</h3>
  <p>${esc(draftLocationLabel({ storage: "local" }))} — drafts you have not synced. ${esc(draftLocationLabel({ storage: "synced" }))} — only with sync switched on.</p>
  <h3 class="pr-h3">Consent</h3>
  <p class="pr-muted">Each permission is withdrawn on its own. Withdrawing one does not change the others.</p>
  <ul class="pr-list">${cc.map((c) => `<li><strong>${esc(LABEL[c.scope] || c.scope)}</strong>: ${c.granted ? '<span class="pr-state pr-state--good">On</span>' : '<span class="pr-state pr-state--unknown">Off</span>'}
    ${c.receipt ? `<span class="pr-muted"> · receipt ${esc(c.receipt.id)} from ${esc(c.receipt.granted_at)}${c.receipt.revoked_at ? `, withdrawn ${esc(c.receipt.revoked_at)}` : ""}</span>` : ""}
    <br><span class="pr-muted">${esc(c.retention)}</span>
    <br>${c.granted ? `<button type="button" class="pr-btn" data-withdraw="${esc(c.scope)}">Withdraw</button>` : ""}<button type="button" class="pr-btn" data-try="${esc(c.scope)}">Try a request that needs it</button></li>`).join("")}</ul>
  <div id="ps-receipt" role="status">${lastReceipt ? `<p class="pr-ok">Receipt ${esc(lastReceipt.id)}: “${esc(LABEL[lastReceipt.scope])}” withdrawn at ${esc(lastReceipt.at)}. ${esc(lastReceipt.retention)}</p>` : ""}</div>
  ${accountCenter(cc)}`;
  wireAccountCenter();
  $("#panel-scope").querySelectorAll("[data-withdraw]").forEach((b) => (b.onclick = () => {
    const scope = b.dataset.withdraw;
    const r = receipts.find((x) => x.scope === scope && !x.revoked_at);
    if (r) r.revoked_at = NOW;
    const c = consentCenter(receipts).find((x) => x.scope === scope);
    lastReceipt = { id: "wd_" + scope, scope, at: NOW, retention: c.retention };
    renderScope().then(() => { $("#ps-receipt").focus?.(); say(`${LABEL[scope]} withdrawn. ${c.retention}`); });
  }));
  $("#panel-scope").querySelectorAll("[data-try]").forEach((b) => (b.onclick = () => {
    const c = consentCenter(receipts).find((x) => x.scope === b.dataset.try);
    say(c.granted ? `${LABEL[c.scope]}: allowed.` : `${LABEL[c.scope]}: refused — ${c.effect}.`);
    b.insertAdjacentHTML("afterend", `<span class="pr-muted"> ${c.granted ? "Allowed." : "Refused: consent is off."}</span>`);
  }));
}

/* #816 account center (S04): currency on return, data rights, team, notifications, company sign-in */
const acc = { del: 0, receipt: null, currency: "EUR" };
function receiptHtml(r) {
  const rows = Object.entries(r.deleted || {}).map(([k, n]) => `<li>${esc(k.replace(/_/g, " "))}: ${esc(n)} removed</li>`).join("");
  const kept = (r.kept || []).map((k) => `<li>${esc(k.category)}${k.until ? ` — kept until ${esc(k.until)}` : ""}: ${esc(k.reason)}</li>`).join("");
  return `<h4 class="pr-h3" id="pd-receipt-h" tabindex="-1">${r.receipt_id ? `Receipt ${esc(r.receipt_id)}` : "No receipt"} · ${esc(r.state.replace(/_/g, " "))}</h4>
  <p>${esc(r.message)}</p>
  ${rows ? `<p class="pr-muted">Removed</p><ul class="pr-list">${rows}</ul>` : ""}
  ${r.failed && r.failed.length ? `<p class="pr-muted">Not removed</p><ul class="pr-list">${r.failed.map((f) => `<li>${esc(f.replace(/_/g, " "))}</li>`).join("")}</ul>` : ""}
  ${kept ? `<p class="pr-muted">Kept, and why</p><ul class="pr-list">${kept}</ul>` : ""}
  ${r.kept_on_devices ? `<p class="pr-muted">${esc(r.kept_on_devices)}</p>` : ""}
  ${r.challenge ? `<p><a class="pr-btn" style="display:inline-block;text-decoration:none" href="${esc(r.challenge.href)}">${esc(r.challenge.label)}</a></p>` : ""}`;
}
function accountCenter(cc) {
  const cur = currencyOnReturn({ currency: acc.currency }, RETURN_RATES, NOW);
  const team = teamRoster(TEAM_SAMPLE.members, { viewer: TEAM_SAMPLE.viewer, seats: seatState(TEAM_SAMPLE.seats) });
  const notes = notificationSettings({ alerts_email: true, ai_digest: true }, cc);
  const sso = enterpriseSignInReadiness(SSO_SAMPLE);
  const corr = dataRightsReceipt("correction", {});
  return `
  <h3 class="pr-h3" id="pc-cur-h">Currency after you return</h3>
  <label class="pr-label" for="pc-cur">Display currency saved with the return path</label>
  <select id="pc-cur" class="pr-input" style="max-width:200px">${["USD", "EUR", "GBP", "CHF"].map((c) => `<option${c === acc.currency ? " selected" : ""}>${c}</option>`).join("")}</select>
  <p id="pc-cur-out">${cur.fx === "dated" ? `Values in ${esc(cur.currency)} at ${esc(cur.rate)} per USD, rate dated ${esc(cur.as_of)}.` : cur.fx === "not_needed" ? "Values in USD; no conversion needed." : `<span class="pr-state pr-state--unknown">Withheld</span> ${esc(cur.message)}`}</p>
  <h3 class="pr-h3">Your data</h3>
  <p class="pr-muted">Export, correction and deletion use the existing account endpoints. These are sample answers; nothing is sent.</p>
  <ul class="pr-list"><li><strong>Download a copy</strong>: ${esc(dataRightsReceipt("export", { status: 200, body: {}, now: NOW }).message)}</li>
  <li><strong>Correct a report figure</strong>: ${esc(corr.message)} <a class="pr-btn" style="display:inline-block;text-decoration:none" href="${esc(corr.next.href)}">${esc(corr.next.label)}</a></li></ul>
  <label class="pr-label" for="pd-scn">Sample deletion answer</label>
  <select id="pd-scn" class="pr-input" style="max-width:340px">${DELETION_SCENARIOS.map((d, i) => `<option value="${i}"${i === acc.del ? " selected" : ""}>${esc(d.label)}</option>`).join("")}</select>
  <p><button type="button" class="pr-btn" id="pd-go">Show deletion receipt</button></p>
  <div id="pd-receipt" role="status">${acc.receipt ? receiptHtml(acc.receipt) : ""}</div>
  <h3 class="pr-h3">Team and seats</h3>
  <p>${team.seats && team.seats.state !== "not_applicable" ? `Seats: ${esc(team.seats.used)} of ${esc(team.seats.total)} in use.` : ""} ${team.can_manage ? "" : "Only owners and admins see full email addresses."}</p>
  <div class="pr-table-wrap"><table class="pr-table" id="pt-team"><caption class="pr-muted" style="text-align:left">Members and roles</caption><thead><tr><th scope="col">Member</th><th scope="col">Role</th><th scope="col">State</th></tr></thead>
  <tbody>${team.rows.map((m) => `<tr><th scope="row">${esc(m.email)}</th><td>${esc(m.role.replace(/_/g, " "))}</td><td>${esc(m.state)}</td></tr>`).join("")}</tbody></table></div>
  <h3 class="pr-h3">Notifications</h3>
  <ul class="pr-list" id="pn-list">${notes.map((n) => `<li><strong>${esc(n.label)}</strong>: ${n.on ? "On" : "Off"}${n.reason ? ` <span class="pr-muted">— ${esc(n.reason)}</span>` : ""}</li>`).join("")}</ul>
  <h3 class="pr-h3">Company sign-in</h3>
  <p id="pe-sso"><span class="pr-state pr-state--unknown">${sso.state === "ready_for_review" ? "Ready for review" : "Not ready"}</span> ${esc(sso.message)}</p>
  <ul class="pr-list">${sso.items.map((i) => `<li>${i.done ? "Done" : "To do"}: ${esc(i.label)}</li>`).join("")}</ul>`;
}
function wireAccountCenter() {
  $("#pc-cur").onchange = (e) => { acc.currency = e.target.value; renderScope().then(() => { $("#pc-cur").focus(); say($("#pc-cur-out").textContent); }); };
  $("#pd-scn").onchange = (e) => { acc.del = Number(e.target.value); acc.receipt = null; renderScope().then(() => $("#pd-scn").focus()); };
  $("#pd-go").onclick = () => {
    const d = DELETION_SCENARIOS[acc.del];
    acc.receipt = dataRightsReceipt("deletion", { status: d.status, body: d.body, holds: d.holds, now: NOW });
    renderScope().then(() => { $("#pd-receipt-h").focus(); say(acc.receipt.message); });
  };
}

/* ---------------- #817 plan ---------------- */
const planState = { i: 1, ran: 0, a: "pro", b: "enterprise" };
const once = new Map();
const cellText = { included: "Included", no: "—", separate: "Separate permission", limited: "Limited" };
const PLAN_IDS = ["free", "pro", "plus", "enterprise"];
const STATE_TEXT = { active: "Active", trial: "Trial", past_due: "Payment overdue", suspended: "Suspended", downgraded: "Ended — now Free", unknown: "Unknown" };
function renewalText(r) {
  if (r.kind === "renews") return `Renews on ${r.at}`;
  if (r.kind === "ends") return `Ends on ${r.at} (renewal cancelled)${r.days_left != null ? ` — ${r.days_left} day${r.days_left === 1 ? "" : "s"} left` : ""}`;
  if (r.kind === "ended") return "Ended";
  if (r.kind === "none") return "No renewal (Free)";
  return "Unknown";
}
function seatsText(x) {
  if (x.state === "not_applicable") return "Single member";
  if (x.state === "unknown") return x.message;
  return `${x.used} of ${x.total} in use${x.message ? ` — ${x.message}` : ""}`;
}
function aiText(x) {
  if (x.state === "not_offered") return "Not included in this plan";
  if (x.state === "unknown") return x.message;
  const cost = x.cost === "none" ? "no extra charge" : x.cost === "unknown" ? "extra charge not yet priced (shown as unknown, not as zero)" : `extra charge ${usdText(x.cost.nano_usd)}`;
  return `${x.used} of ${x.included} requests used this period${x.extra ? `; ${x.extra} beyond the allowance, ${cost}` : `; ${x.remaining} left`}`;
}
const usdText = (nano) => "USD " + (nano / 1e9).toFixed(2);
function planTable(cmp, caption) {
  return `<div class="pr-table-wrap"><table class="pr-table"><caption class="pr-muted" style="text-align:left">${esc(caption)}</caption><thead><tr><th scope="col">Feature</th>${cmp.plans.map((p) => `<th scope="col">${esc(p.label)}</th>`).join("")}</tr></thead>
  <tbody>${cmp.rows.map((r) => `<tr><th scope="row">${esc(r.label)}</th>${cmp.plans.map((p) => `<td>${esc(cellText[r.cells[p.id]] || r.cells[p.id])}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function renderPlan() {
  const f = PLAN_FIXTURES[planState.i];
  const cmp = comparisonRows();
  const two = comparisonRows([planState.a, planState.b]);
  const btn = reportButton(f.ctx);
  const bill = billingState(f.billing, { now: NOW });
  const invoice = f.billing && f.billing.invoice_status == null ? "—" : bill.invoice === "unknown" ? "Unknown — we could not read the invoice status; nothing is charged or changed because of it" : esc(bill.invoice);
  const opt = (sel) => PLAN_IDS.map((id) => `<option value="${id}"${id === sel ? " selected" : ""}>${esc(cmp.plans.find((p) => p.id === id).label)}</option>`).join("");
  $("#panel-plan").innerHTML = `
  <h3 class="pr-h3">Your plan</h3>
  <label class="pr-label" for="pp-fixture">Sample account</label>
  <select id="pp-fixture" class="pr-input" style="max-width:340px">${PLAN_FIXTURES.map((x, i) => `<option value="${i}"${i === planState.i ? " selected" : ""}>${esc(x.label)}</option>`).join("")}</select>
  ${bill.message ? `<p id="pp-msg" class="pr-muted" role="note">${esc(bill.message)}</p>` : ""}
  <dl class="pr-kv" id="pp-kv"><dt>Plan state</dt><dd>${esc(STATE_TEXT[bill.state] || bill.state)}${bill.restored ? " (restored)" : ""}</dd>
  <dt>Renewal</dt><dd>${esc(renewalText(bill.renewal))}</dd>
  <dt>Invoice</dt><dd>${invoice}</dd>
  <dt>Seats</dt><dd>${esc(seatsText(bill.seats))}</dd>
  <dt>Report allowance</dt><dd>${esc(String(bill.allowance || "—").replace(/_/g, " "))}</dd>
  <dt>Assistant (AI) usage</dt><dd id="pp-ai">${esc(aiText(bill.ai))}<br><span class="pr-muted">${esc(bill.ai.note)}</span></dd>
  <dt>Local exports</dt><dd>${bill.local_exports_available ? "Still available" : "—"}</dd></dl>
  <p><button type="button" class="pr-btn pr-btn--primary" id="pp-new"${btn.enabled ? "" : " disabled aria-describedby=\"pp-why\""}>${esc(btn.label)}</button>
  ${btn.enabled ? "" : `<span id="pp-why" class="pr-muted">${esc(btn.message || btn.reason || "Not available on this plan")}</span>`}</p>
  <p class="pr-muted">The button, the table and the server's permission check use the same rules: ${can(f.ctx, "create").ok === btn.enabled ? "they agree for this account." : "MISMATCH — please report it."}</p>
  <p id="pp-ran" role="status" class="pr-muted">${planState.ran ? `Requests started: ${planState.ran} (a repeated click is the same request).` : ""}</p>
  <h3 class="pr-h3">Compare two plans</h3>
  <div class="pr-row" style="display:flex;flex-wrap:wrap;gap:8px">
    <span><label class="pr-label" for="pp-a">First plan</label><select id="pp-a" class="pr-input">${opt(planState.a)}</select></span>
    <span><label class="pr-label" for="pp-b">Second plan</label><select id="pp-b" class="pr-input">${opt(planState.b)}</select></span>
  </div>
  <div id="pp-two">${planTable(two, `${two.plans[0].label} compared with ${two.plans[1].label}`)}</div>
  <h3 class="pr-h3">What each plan includes</h3>
  ${planTable(cmp, "All plans")}
  <p class="pr-muted">${esc(cmp.note)}</p>`;
  $("#pp-fixture").onchange = (e) => { planState.i = Number(e.target.value); planState.ran = 0; once.clear(); renderPlan(); $("#pp-fixture").focus(); };
  for (const k of ["a", "b"]) $("#pp-" + k).onchange = (e) => { planState[k] = e.target.value; renderPlan(); $("#pp-" + k).focus(); };
  $("#pp-new").onclick = () => {
    if (!btn.enabled) return;
    requestOnce(once, "new-report-" + planState.i, () => { planState.ran++; });
    renderPlan(); $("#pp-new").focus(); say("Request started once; repeated clicks do not start another.");
  };
}

/* ---------------- #818/#819 admin boundary ---------------- */
const adminState = { role: "operator", reauth: false, log: [] };
const controlState = { admission: ADMISSION, requests: new Map(), audit: [] };
function renderAdmin() {
  const until = adminState.reauth ? "2026-12-10T11:00:00Z" : "2026-12-10T13:00:00Z";
  const who = { role: adminState.role, authenticated_until: until };
  const cat = sourceCatalog(ADMISSION);
  const stateText = { permitted: "Can open", denied: "No access", reauth: "Sign in again first" };
  $("#panel-admin").innerHTML = `
  <p class="pr-warn">Preview of access rules only. Production controls are ${CONTROLS_LIVE ? "ON" : "off"}: nothing on this page changes a network, model, bill or support case.</p>
  <label class="pr-label" for="pa-role">View as role</label>
  <select id="pa-role" class="pr-input" style="max-width:260px">${ADMIN_ROLES.map((r) => `<option${r === adminState.role ? " selected" : ""}>${r}</option>`).join("")}</select>
  <label class="pr-check" style="display:flex;gap:8px;margin:10px 0"><input type="checkbox" id="pa-reauth"${adminState.reauth ? " checked" : ""}> Session older than the re-authentication window</label>
  <h3 class="pr-h3">Admin destinations</h3>
  <div class="pr-table-wrap"><table class="pr-table"><thead><tr><th scope="col">Destination</th><th scope="col">Access</th></tr></thead>
  <tbody>${ADMIN_DESTINATIONS.map((d) => { const a = destinationAccess(d.id, who, { now: NOW }); return `<tr><th scope="row">${esc(d.id)} ${esc(d.label)}</th><td class="pr-state pr-state--${a.state === "permitted" ? "good" : a.state === "reauth" ? "warn" : "unknown"}">${stateText[a.state] || esc(a.state)}</td></tr>`; }).join("")}</tbody></table></div>
  <h3 class="pr-h3">Networks (from the admission file, ${esc(ADMISSION.version)})</h3>
  <p class="pr-muted">${ADMISSION.production_candidates} production candidates and ${ADMISSION.test_modes} test modes. None can be enabled here.</p>
  <div class="pr-table-wrap"><table class="pr-table"><thead><tr><th scope="col">Network</th><th scope="col">Decision</th><th scope="col">Reason</th></tr></thead>
  <tbody>${cat.map((c) => `<tr><th scope="row">${esc(c.network)}</th><td>${esc(c.decision)}</td><td>${esc(c.reason)}</td></tr>`).join("")}</tbody></table></div>
  <h3 class="pr-h3">Try an action</h3>
  <div class="pr-actions">
    <button type="button" class="pr-btn" data-act="enable">Enable “base”</button>
    <button type="button" class="pr-btn" data-act="freeze">Freeze “ethereum”</button>
    <button type="button" class="pr-btn" data-act="replay">Replay 500 blocks on the simulator</button>
    <button type="button" class="pr-btn" data-act="promote">Promote a model I prepared</button>
    <button type="button" class="pr-btn" data-act="usage">Open usage</button>
    <button type="button" class="pr-btn" data-act="support">Open a support case</button>
  </div>
  <ul class="pr-list" id="pa-log" aria-live="polite">${adminState.log.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
  <h3 class="pr-h3">Incident closure</h3>
  ${[["fork", [{ generation: "gen-1", original: "a".repeat(64), replacement: "b".repeat(64) }], "audit:rv:1"], ["stale_source", [{ generation: "gen-2", original: "c".repeat(64) }], null]].map(([kind, affected, rv]) => {
    const inc = incidentClosure({ id: "inc_" + kind, kind, network: "simulator", opened_at: NOW, closed_at: rv ? "2026-12-10T13:00:00Z" : null, operator_ref: "audit:op:1", reviewer_ref: rv, affected });
    return `<p><strong>${esc(kind.replace(/_/g, " "))}</strong>: ${inc.closable ? "can be closed" : "cannot be closed yet"} · ${inc.affected_reports.map((a) => `${esc(a.generation)} original ${esc(a.original_sha256.slice(0, 12))}… → ${a.replacement_sha256 ? esc(a.replacement_sha256.slice(0, 12)) + "…" : "no replacement yet"}`).join("; ")}${inc.reasons?.length ? ` · ${esc(inc.reasons.join(", "))}` : ""}</p>`;
  }).join("")}`;
  $("#pa-role").onchange = (e) => { adminState.role = e.target.value; renderAdmin(); $("#pa-role").focus(); };
  $("#pa-reauth").onchange = (e) => { adminState.reauth = e.target.checked; renderAdmin(); $("#pa-reauth").focus(); };
  const actor = { id: "you", role: adminState.role, elevated_until: adminState.reauth ? "2026-12-10T11:00:00Z" : "2026-12-10T13:00:00Z" };
  const reviewer = { id: "rv1", role: "reviewer" };
  $("#panel-admin").querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => {
    const a = b.dataset.act;
    let r;
    if (a === "enable") r = requestControl(controlState, { id: "ui-enable", action: "enable", network: "base", actor, now: NOW });
    else if (a === "freeze") r = requestControl(controlState, { id: "ui-freeze-" + adminState.role + adminState.reauth, action: "freeze", network: "ethereum", actor, reviewer, now: NOW });
    else if (a === "replay") r = requestControl(controlState, { id: "ui-replay-" + adminState.role + adminState.reauth, action: "replay", network: "simulator", actor, reviewer, blocks: 500, now: NOW });
    else if (a === "promote") r = promoteModel({ id: "m", version: "2", previous: "1", prepared_by: "you", validation: { expires_at: "2027-01-01" } }, { id: "you", role: adminState.role }, { now: NOW });
    else if (a === "usage") r = usageView([{ account_ref: "acct_1", period: "2026-12", issued_reports: 3, ai_tokens: 0, fee: null, book_id: "bk_hidden", positions: [1] }], adminState.role);
    else r = supportView({ id: "case1", scope: ["0x1234567890abcdef"], subject: "export failed", access_until: "2026-12-10T13:00:00Z" }, { now: NOW, role: adminState.role });
    const text = `${b.textContent} as ${adminState.role}: ${r.ok || r.status === "accepted_fixture_only" || r.status === "acknowledged" ? `allowed${r.status ? ` (${r.status.replace(/_/g, " ")})` : ""}${a === "usage" && r.rows ? ` — ${r.rows.length} synthetic row(s), fee ${r.rows[0].fee.state}, no book details` : ""}${a === "support" && r.scope ? ` — scope shown as ${r.scope.join(", ")}` : ""}` : `refused (${String(r.reason || r.status || "not permitted").replace(/_/g, " ")})`}${r.duplicate ? " — same request as before, no second action" : ""}`;
    adminState.log.unshift(text);
    renderAdmin(); $(`#panel-admin [data-act="${a}"]`).focus(); say(text);
  }));
}

/* ---------------- #820 recovery ---------------- */
function renderRecovery() {
  $("#panel-recovery").innerHTML = `
  <h3 class="pr-h3">When something cannot be shown</h3>
  <p>Site and feed status, with the last verified time, is on the <a href="/trust/">trust center</a>. These are the states every Pro screen uses; each has one safe way back.</p>
  <ul class="pr-list">${Object.keys(RECOVERY_STATES).map((code) => { const r = recoveryFor(code, { returnTo: "/dashboard/workspace/" }); return `<li><strong>${esc(r.title)}</strong> (${esc(r.code)}): ${esc(r.body)} <a class="pr-btn" style="display:inline-block;text-decoration:none" href="${esc(r.return_to)}">${esc(r.action)}</a></li>`; }).join("")}</ul>
  <p class="pr-muted">A return address from outside this site is never followed: it falls back to the dashboard (${esc(recoveryFor(404, { returnTo: "https://example.invalid" }).return_to)}).</p>`;
}

await renderScope(); renderPlan(); renderAdmin(); renderRecovery();
const start = tabs.find((t) => t.id === "tab-" + location.hash.slice(1));
if (start) selectTab(start, false);
