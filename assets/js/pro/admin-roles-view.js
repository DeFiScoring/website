// assets/js/pro/admin-roles-view.js
// ----------------------------------------------------------------------------
// The role workspaces on /dashboard/workspace/#admin (#819), behind
// `pro_shell`. Every rule is in admin-roles.js; this file renders its answers
// over synthetic records. No request is made and nothing is stored.
//
//   mountAdminRoles(el, { say, onOpen })  → { open(id) }
// ----------------------------------------------------------------------------

import {
  ADMIN_DESTINATIONS, ACCESS_LABEL, STAFF_ROLES, destinationById, destinationAccess, destinationView, requestGrant,
  supportCase, createRelease, releaseBlockers, releaseStep, usageReport, expiryProjection, usd,
  POLICY_EDITOR_ENABLED, draftPolicy,
} from "./admin-roles.js";
import { ADMIN_NOW, ADMIN_DATA, PUBLISHERS, RELEASE, COMPARISON, USAGE_SCENARIOS, EXPIRING, SUPPORT_CASES } from "./admin-samples.js";
import { esc } from "./export.js";

const REASON = {
  time_unknown: "the time could not be read", role_not_permitted: "this role cannot do that", no_previous_version: "there is no earlier version to restore",
  reason_required: "a reason is required", rollback_already_proposed: "a rollback is already waiting for a second publisher", nothing_to_confirm: "no rollback is waiting",
  self_approval: "the person who asked cannot also approve", self_promotion: "you prepared or proposed this version; a different publisher must act",
  unknown_action: "unknown action", unknown_version: "unknown version", release_denied: "this release was denied", version_rolled_back: "this version was rolled back",
  already_proposed: "it is already past the proposal step", not_waiting_for_approval: "it is not waiting for approval", second_approval_required: "a second publisher has not approved it",
  preparer_unknown: "nobody is recorded as its preparer", blocked_by_exception: "an open exception blocks it", validation_missing: "it has no validation",
  validation_expired: "its validation has expired", override_expired: "its override has expired", active_version_changed: "the active version changed after the proposal",
  rollback_waiting: "a rollback is waiting", editor_disabled: "the policy editor is off", not_assigned: "the case is not assigned to you", case_closed: "the case is closed", case_access_expired: "access to the case has expired",
};
const ACTION = { propose: "Propose", approve: "Approve", deny: "Deny release", promote: "Promote", rollback_propose: "Propose rollback", rollback_confirm: "Confirm rollback" };
const STAGE = { registered: "Registered", proposed: "Waiting for a second publisher", approved: "Approved, not promoted", denied: "Release denied", active: "Active", rolled_back: "Rolled back" };
const ACTOR = { support: "sup1", finance: "fin1", research: "analyst1", auditor: "aud1", operator: "op1", owner: "own1", member: "you" };
const LATER = (min) => new Date(Date.parse(ADMIN_NOW) + min * 60e3).toISOString().replace(".000Z", "Z");
const state = (kind, text) => `<span class="pr-state pr-state--${kind}">${esc(text)}</span>`;
const options = (list, sel) => list.map(([v, l]) => `<option value="${esc(v)}"${v === sel ? " selected" : ""}>${esc(l)}</option>`).join("");
// Table roles are written out because the phone layout (.pr-stack) changes `display`, which can drop them.
const table = (caption, heads, rows) => `<table class="pr-table pr-stack" role="table"><caption class="pr-muted" style="text-align:left">${esc(caption)}</caption><thead role="rowgroup"><tr role="row">${heads.map((h) => `<th scope="col" role="columnheader">${esc(h)}</th>`).join("")}</tr></thead><tbody role="rowgroup">${rows.map((r) => `<tr role="row">${r.map((c, i) => (i ? `<td role="cell" data-label="${esc(heads[i])}">${esc(c)}</td>` : `<th scope="row" role="rowheader">${esc(c)}</th>`)).join("")}</tr>`).join("")}</tbody></table>`;
const heading = (t) => `<h5 class="pr-h3">${esc(t)}</h5>`;

export function mountAdminRoles(el, { say = () => {}, onOpen = () => {} } = {}) {
  const s = { role: "support", person: "pub1", old: false, load: "ok", dest: null, grant: null, grantNow: ADMIN_NOW, release: createRelease(RELEASE), cand: "hf-demo.2", step: 0, msg: "", usage: "uncertain", policyMsg: "" };
  const actorId = () => (s.role === "publisher" ? s.person : ACTOR[s.role]);
  const session = () => ({ id: actorId(), role: s.role, authenticated_until: s.old ? LATER(-60) : LATER(120) });
  const ctx = () => ({ now: s.grantNow, grants: s.grant ? [s.grant] : [] });
  const $ = (q) => el.querySelector(q);

  function access(d) {
    const a = destinationAccess(d.id, session(), ctx());
    if (a.state === "permitted") return state("good", a.granted_until ? "Read-only until the grant ends" : ACCESS_LABEL[a.level]);
    if (a.state === "reauth") return state("warn", "Sign in again first");
    return state("unknown", a.grantable ? "No access; can be requested for a case" : "No access");
  }

  function releaseHtml(id, level) {
    const r = s.release, c = r.candidates[s.cand], act = level === "act";
    const acts = id === "U190" ? ["propose", "approve", "deny", "promote"] : ["rollback_propose", "rollback_confirm"];
    const blockers = releaseBlockers(c, ADMIN_NOW);
    return `<p id="ar-active">Active: <strong>${esc(r.active)}</strong>. Previous: ${esc(r.previous ?? "none")}.</p>
    ${id === "U190" ? `<label class="pr-label" for="ar-cand">Candidate</label><select id="ar-cand" class="pr-input" style="max-width:420px">${options(Object.values(r.candidates).map((x) => [x.id, `${x.id}: ${x.label}`]), s.cand)}</select>
    <dl class="pr-kv" id="ar-cand-kv"><dt>Stage</dt><dd>${esc(STAGE[c.stage])}</dd><dt>Prepared by</dt><dd>${esc(c.registered_by)}</dd><dt>Proposed by</dt><dd>${esc(c.proposed_by ?? "Nobody yet")}</dd>
    <dt>Second approval</dt><dd>${esc(c.approved_by ?? "None")}</dd><dt>Validation</dt><dd>${esc(`${c.validation.report}, valid until ${c.validation.expires_at}`)}</dd>
    <dt>Would block a release</dt><dd>${blockers.length ? esc(blockers.map((b) => REASON[b]).join("; ")) : "Nothing on record"}</dd></dl>
    ${s.cand === "hf-demo.2" ? table(`hf-demo.1 compared with hf-demo.2. ${COMPARISON.coverage}, as of ${COMPARISON.as_of}`, ["Item", "Active", "Candidate", "Change"], COMPARISON.rows) : ""}`
    : `<p id="ar-rb">${r.rollback ? `Waiting for a second publisher: ${esc(r.rollback.from)} back to ${esc(r.rollback.to)}, asked by ${esc(r.rollback.by)}.` : r.previous ? `A rollback would restore ${esc(r.previous)}. It needs a reason and a second publisher.` : esc(destinationById(id).empty)}</p>`}
    ${act ? `<label class="pr-label" for="ar-person">Acting as</label><select id="ar-person" class="pr-input" style="max-width:260px">${options(PUBLISHERS.map((p) => [p.id, p.label]), s.person)}</select>
    <label class="pr-label" for="ar-reason">Reason (needed to deny or roll back)</label><input id="ar-reason" class="pr-input" style="max-width:420px" maxlength="200" autocomplete="off">
    <div class="pr-actions">${acts.map((a) => `<button type="button" class="pr-btn" data-step="${a}">${esc(ACTION[a])}</button>`).join("")}<button type="button" class="pr-btn" id="ar-reset">Start again</button></div>`
    : '<p class="pr-muted">This role can read the release and its history. Only publishers act on it.</p>'}
    <p id="ar-msg" class="${s.msg.startsWith("Refused") ? "pr-warn" : s.msg ? "pr-ok" : "pr-muted"}">${esc(s.msg || "Nothing done yet in this rehearsal.")}</p>
    ${heading("History")}
    ${r.audit.length ? table("Every attempt, refused ones included", ["No.", "Time", "Who", "Action", "Version", "Outcome", "Reason"], r.audit.map((a) => [a.seq, a.at, a.actor, ACTION[a.action] || a.action, a.target, a.result === "done" ? "Done" : "Refused", a.result === "refused" ? REASON[a.reason] || a.reason : a.reason ?? ""])) : '<p class="pr-muted" id="ar-noaudit">No attempts yet.</p>'}`;
  }

  function usageHtml(level) {
    const sc = USAGE_SCENARIOS.find((x) => x.id === s.usage);
    const u = usageReport(sc.record, level);
    const cost = (c) => (c.state === "known" ? usd(c.nano) : c.state === "hidden" ? "Hidden for this role" : "Unknown: no quoted price");
    const T = { known: () => usd(u.total.nano), at_least: () => `At least ${usd(u.total.nano)}; ${u.total.unpriced_lines} line without a price`, hidden: () => "Hidden for this role", unknown: () => "Unknown" };
    const B = { not_set: () => "No budget set", exhausted: () => `Used up (budget ${usd(u.budget.limit_nano)}). New paid work is paused; reports do not use it.`, uncertain: () => `Budget ${usd(u.budget.limit_nano)}. What is left is unknown while a price is missing.`, available: () => `${usd(u.budget.remaining_nano)} left of ${usd(u.budget.limit_nano)}`, hidden: () => "Hidden for this role" };
    const P = { reached: () => "The budget is already used up", unknown: () => (u.projection.reason === "no_limit" ? "Not projected: no budget set" : "Not projected: a price or the period is missing"), within_period: () => "Stays within the budget at the current rate", reaches_limit: () => `Reaches the budget around ${u.projection.on} at the current rate`, hidden: () => "Hidden for this role" };
    return `<label class="pr-label" for="ar-usage">Sample period</label><select id="ar-usage" class="pr-input" style="max-width:340px">${options(USAGE_SCENARIOS.map((x) => [x.id, x.label]), s.usage)}</select>
    ${table(`Usage so far this period, as of ${u.as_of}. Synthetic quantities and prices`, ["Item", "Quantity", "Cost"], u.lines.map((l) => [l.name, l.quantity == null ? "Not recorded" : `${l.quantity.toLocaleString("en-US")} ${l.unit}`, cost(l.cost)]))}
    <dl class="pr-kv" id="ar-cost"><dt>Total</dt><dd>${esc(T[u.total.state]())}</dd><dt>Budget</dt><dd>${esc(B[u.budget.state]())}</dd><dt>Projection</dt><dd>${esc(P[u.projection.state]())}</dd></dl>
    ${level === "quantities" ? "" : `${heading("Plans ending in the next 30 days")}<ul class="pr-list" id="ar-expiry">${expiryProjection(EXPIRING, { now: ADMIN_NOW }).map((e) => `<li>${esc(e.ref)} · ${esc(e.plan)}: ${esc(e.state === "ending" ? `ends in ${e.days_left} days` : e.state === "unknown" ? "end date unknown" : e.state === "ended" ? "ended" : "not in this window")}</li>`).join("")}</ul>`}
    ${heading("Cost limits")}
    <fieldset id="ar-policy" class="pr-card"${POLICY_EDITOR_ENABLED ? "" : " disabled"}><legend>Policy editor: ${POLICY_EDITOR_ENABLED ? "on" : "off"}</legend>
    <label class="pr-label" for="ar-limit">Monthly limit in USD</label><input id="ar-limit" class="pr-input" style="max-width:220px" inputmode="numeric" placeholder="Not set">
    <button type="button" class="pr-btn" id="ar-draft">Draft a change</button></fieldset>
    <p class="pr-muted" id="ar-policy-why">${POLICY_EDITOR_ENABLED ? "" : "The editor is off, so no limit can be drafted or changed here. "}When it is on, a second financial admin must approve a draft, and applying it is a separate step.</p>
    ${s.role === "finance" ? '<p><button type="button" class="pr-btn" id="ar-try-policy">Try to draft a limit anyway</button></p>' : ""}<p id="ar-policy-msg" role="status">${esc(s.policyMsg)}</p>`;
  }

  function supportHtml() {
    return `${heading("Your cases")}<ul class="pr-list" id="ar-cases">${SUPPORT_CASES.map((c) => {
      const r = supportCase(c, { now: s.grantNow, role: s.role, actor: actorId() });
      return `<li><strong>${esc(c.id)}</strong>: ${r.ok ? `${esc(r.subject)}. Scope ${esc(r.scope.join(", "))}. Open until ${esc(r.access_until)}.` : `Not shown: ${esc(REASON[r.reason])}.`}</li>`;
    }).join("")}</ul>`;
  }

  function viewHtml() {
    if (!s.dest) return "";
    const d = destinationById(s.dest);
    const v = destinationView(s.dest, session(), ["U190", "U191", "U192"].includes(s.dest) ? { as_of: COMPARISON.as_of, coverage: null, rows: s.load === "empty" ? [] : [{}] } : s.load === "empty" ? { ...ADMIN_DATA[s.dest], coverage: "0 records", rows: [] } : ADMIN_DATA[s.dest], { ...ctx(), load: s.load === "empty" ? "ok" : s.load });
    let body;
    if (v.state === "reauth") body = '<p class="pr-warn">Your session is too old for this view. Sign in again; you come back to this page.</p><p><button type="button" class="pr-btn pr-btn--primary" id="ar-signin">Sign in again (sample)</button></p>';
    else if (v.state === "denied") body = `<p class="pr-warn">${esc(STAFF_ROLES[s.role]?.label ?? "A member")} cannot open this view. It is open to: ${esc(v.allowed_roles.join(", "))}.</p>${v.grantable ? '<p><button type="button" class="pr-btn" id="ar-grant">Ask for 30 minutes, case SUP-208 (sample)</button></p>' : ""}`;
    else if (v.state === "unavailable") body = '<p class="pr-warn">This view could not be loaded, so its state is unknown. Nothing was changed.</p><p><button type="button" class="pr-btn" id="ar-retry">Try again</button></p>';
    else if (v.state === "loading") body = "<p>Loading. No earlier values are shown meanwhile.</p>";
    else if (v.state === "empty") body = `<p id="ar-empty">${esc(v.message)}</p>`;
    else if (s.dest === "U190" || s.dest === "U191") body = releaseHtml(s.dest, v.level);
    else if (s.dest === "U192") body = usageHtml(v.level);
    else body = `${table(`${d.label}: ${v.coverage}, as of ${v.as_of}`, v.columns.map((c) => c.label), v.rows)}${v.level === "masked" ? '<p class="pr-muted">References are masked for this role.</p>' : ""}${v.granted_until ? `<p class="pr-muted" id="ar-until">This access ends at ${esc(v.granted_until)}.</p><p><button type="button" class="pr-btn" id="ar-lapse">Let 30 minutes pass (sample)</button></p>` : ""}${s.dest === "U027" && s.role === "support" ? supportHtml() : ""}`;
    return `<section aria-labelledby="ar-view-h" class="pr-card" id="ar-view" data-state="${esc(v.state)}"><h4 class="pr-h" id="ar-view-h" tabindex="-1">${esc(d.id)} ${esc(d.label)}</h4>${body}
    <p><button type="button" class="pr-btn" id="ar-back">Back to the list</button></p></section>`;
  }

  function render(focus) {
    el.innerHTML = `
    <h3 class="pr-h3">What each staff role can open</h3>
    <p class="pr-muted">Synthetic records. The server makes the real decision; this page shows the same rules. No role combines billing with model release.</p>
    <label class="pr-label" for="ar-role">View as role</label>
    <select id="ar-role" class="pr-input" style="max-width:260px">${options([...Object.entries(STAFF_ROLES).map(([k, r]) => [k, r.label]), ["member", "Member (not staff)"]], s.role)}</select>
    <label class="pr-label" for="ar-load">Sample answer from the server</label>
    <select id="ar-load" class="pr-input" style="max-width:260px">${options([["ok", "Records"], ["empty", "No records"], ["loading", "Still loading"], ["unavailable", "Unavailable"]], s.load)}</select>
    <label class="pr-check" style="display:flex;gap:8px;margin:10px 0;min-height:44px;align-items:center"><input type="checkbox" id="ar-old"${s.old ? " checked" : ""}> Session is too old</label>
    <div class="pr-table-wrap"><table class="pr-table" id="ar-table"><caption class="pr-muted" style="text-align:left">Administration and governance views</caption><thead><tr><th scope="col">View</th><th scope="col">Access</th><th scope="col"><span class="sr-only">Open</span></th></tr></thead>
    <tbody>${ADMIN_DESTINATIONS.map((d) => `<tr><th scope="row">${esc(d.id)} ${esc(d.label)}</th><td>${access(d)}</td><td><button type="button" class="pr-btn" data-open="${d.id}" aria-label="Open ${esc(d.label)}"${s.dest === d.id ? ' aria-current="true"' : ""}>Open</button></td></tr>`).join("")}</tbody></table></div>
    ${viewHtml()}`;
    wire();
    if (focus) $(focus)?.focus();
  }

  function open(id, focus = true) {
    if (!destinationById(id)) return false;
    s.dest = id; s.msg = ""; s.policyMsg = "";
    onOpen(id);
    render(focus ? "#ar-view-h" : null);
    if (focus) say(`${destinationById(id).label}: ${{ ready: "opened", empty: "no records", denied: "no access", reauth: "sign in again first", unavailable: "unavailable", loading: "loading" }[$("#ar-view").dataset.state]}.`);
    return true;
  }
  const on = (q, ev, fn) => { const n = $(q); if (n) n[ev] = fn; };
  function step(action) {
    s.step++;
    const now = new Date(Date.parse(ADMIN_NOW) + s.step * 15e3).toISOString().replace(".000Z", "Z");
    const r = releaseStep(s.release, { action, actor: { id: actorId(), role: s.role }, candidate: action.startsWith("rollback") ? undefined : s.cand, reason: $("#ar-reason").value, now });
    s.release = r.state;
    s.msg = r.ok ? `${ACTION[action]}: done. Active version is ${r.state.active}.` : `Refused: ${REASON[r.reason]}. Nothing changed.`;
    render(`[data-step="${action}"]`); say(s.msg);
  }
  function wire() {
    on("#ar-role", "onchange", (e) => { s.role = e.target.value; s.msg = ""; s.policyMsg = ""; render("#ar-role"); });
    on("#ar-load", "onchange", (e) => { s.load = e.target.value; render("#ar-load"); });
    on("#ar-old", "onchange", (e) => { s.old = e.target.checked; render("#ar-old"); });
    el.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => open(b.dataset.open)));
    el.querySelectorAll("[data-step]").forEach((b) => (b.onclick = () => step(b.dataset.step)));
    on("#ar-back", "onclick", () => { const id = s.dest; s.dest = null; onOpen(null); render(`[data-open="${id}"]`); });
    on("#ar-signin", "onclick", () => { s.old = false; open(s.dest); });
    on("#ar-retry", "onclick", () => { s.load = "ok"; open(s.dest); });
    on("#ar-grant", "onclick", () => { const r = requestGrant({ requester: actorId(), role: s.role, view: s.dest, ticket: "SUP-208", approver: "reviewer1", now: s.grantNow }); if (r.ok) s.grant = r.grant; open(s.dest); });
    on("#ar-lapse", "onclick", () => { s.grantNow = new Date(Date.parse(s.grantNow) + 30 * 60e3).toISOString().replace(".000Z", "Z"); open(s.dest); });
    on("#ar-cand", "onchange", (e) => { s.cand = e.target.value; s.msg = ""; render("#ar-cand"); });
    on("#ar-person", "onchange", (e) => { s.person = e.target.value; s.msg = ""; render("#ar-person"); });
    on("#ar-reset", "onclick", () => { s.release = createRelease(RELEASE); s.step = 0; s.msg = ""; render("#ar-reset"); say("Rehearsal started again."); });
    on("#ar-usage", "onchange", (e) => { s.usage = e.target.value; render("#ar-usage"); say(`${$("#ar-cost").innerText}`); });
    on("#ar-try-policy", "onclick", () => { const r = draftPolicy({ draft: null }, { actor: { id: actorId(), role: s.role }, field: "monthly_limit_usd", value: 100, now: ADMIN_NOW }); s.policyMsg = r.ok ? "Draft recorded." : `Refused: ${REASON[r.reason]}. Nothing changed.`; render("#ar-try-policy"); say(s.policyMsg); });
  }
  render();
  return { open };
}
