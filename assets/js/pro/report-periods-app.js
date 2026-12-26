// assets/js/pro/report-periods-app.js
// ----------------------------------------------------------------------------
// Compare two saved reports and plan the next review (#782). Comparisons and
// reminders use only this device. A server schedule is separate: it needs the
// saved-drafts consent, prepares an empty draft per period and sends nothing.
// A prepared draft opens on the Reports page, which builds it on this device.
// ----------------------------------------------------------------------------

import { $, deviceStorage, download, draw, esc, memberId, say, warn, when, words } from "./page-kit.js";
import { causeText, comparisonCSV, comparisonJSON, createClient, dueReminder, errorText, revisionFromDraft, trendReason } from "./client-work.js";
import { comparePeriods } from "./compare.js";
import { createLibrary, TEMPLATES } from "./library.js";
import { nextPeriodOf } from "./periods.js";
import { layoutId, layoutOf, templateOf } from "./scheduled-draft.js";
import { SECTION_LABELS } from "./composer.js";

const api = createClient((...a) => fetch(...a));
const storage = deviceStorage();
const CADENCE = { weekly: "Every week", monthly: "Every month", quarterly: "Every quarter" };
const zone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })();
const options = (rows, chosen) => rows.map(([v, t]) => `<option value="${esc(v)}"${v === chosen ? " selected" : ""}>${esc(t)}</option>`).join("");
const cadences = (chosen) => options(Object.entries(CADENCE), chosen);
let lib, account, drafts = [], shown = null;

/* ---------------- comparison ---------------- */

function renderCompare() {
  const list = drafts.map((d) => [d.id, `${d.name} · ${(d.scope?.cutoff || d.input.cutoff || "").slice(0, 10)}`]);
  if (list.length < 2) {
    draw($("#rp-compare"), `<h2 class="pr-h" id="rp-compare-h">Compare two reports</h2>
      <p>${storage ? "You need two saved and previewed reports of your own book." : "This browser does not allow saved reports, so there is nothing to compare."}</p>
      <a class="pr-btn" style="display:inline-flex;align-items:center" href="/dashboard/reports/">Open reports</a>`);
    return;
  }
  draw($("#rp-compare"), `<h2 class="pr-h" id="rp-compare-h">Compare two reports</h2>
    <label class="pr-label" for="rp-a">Earlier report</label><select class="pr-input" id="rp-a">${options(list, list[1][0])}</select>
    <label class="pr-label" for="rp-b">Later report</label><select class="pr-input" id="rp-b">${options(list, list[0][0])}</select>
    <button type="button" class="pr-btn pr-btn--primary" id="rp-go">Compare</button><div id="rp-out"></div>`);
  $("#rp-go").addEventListener("click", compare);
}

function compare() {
  const out = $("#rp-out");
  shown = null;
  const [a, b] = ["#rp-a", "#rp-b"].map((s) => revisionFromDraft(lib.get($(s).value)));
  const bad = [a, b].find((r) => !r.ok);
  if (bad) { out.innerHTML = warn(errorText(bad.reason)); return; }
  if (a.revision.digest === b.revision.digest) { out.innerHTML = warn("Choose two different reports."); return; }
  if (a.revision.book_id !== b.revision.book_id) { out.innerHTML = warn("These reports are about different books, so they cannot be compared."); return; }
  const c = shown = comparePeriods(a.revision, b.revision);
  const cur = [a.revision, b.revision].find((r) => r.digest === c.pinned.from.digest).currency, cur2 = [a.revision, b.revision].find((r) => r.digest === c.pinned.to.digest).currency;
  const cell = (label, v) => `<td data-label="${label}">${v == null ? "" : esc(v)}</td>`;
  const excluded = (side, title) => `<h4 class="pr-h3">${title}</h4>${c.exclusions[side].length ? `<ul class="pr-list">${c.exclusions[side].map((x) => `<li>${esc(x.position_id)}: ${esc(x.status)}, ${esc(words(x.reason))}</li>`).join("")}</ul>` : `<p class="pr-muted">Nothing was left out.</p>`}`;
  out.innerHTML = `<h3 class="pr-h3" id="rp-res-h" tabindex="-1">What changed</h3>
    <table class="pr-table pr-stack"><thead><tr><th scope="col">Report</th><th scope="col">Cutoff</th><th scope="col">Assessed holdings</th><th scope="col">Debt</th><th scope="col">Coverage</th></tr></thead><tbody>
    ${[["Earlier", c.pinned.from, c.totals.from, cur], ["Later", c.pinned.to, c.totals.to, cur2]].map(([n, p, t, u]) => `<tr><th scope="row">${n}</th><td data-label="Cutoff">${when(p.cutoff)}</td>${cell("Assessed holdings", `${t.assessed_value} ${u}`)}${cell("Debt", `${t.debt_value} ${u}`)}${cell("Coverage", t.coverage)}</tr>`).join("")}</tbody></table>
    ${c.trend.shown ? `<p id="rp-trend"><strong>${esc(c.trend.pct)}%</strong> change in assessed holdings. This includes deposits and withdrawals; it is not a return.</p>`
      : `<p class="pr-warn" id="rp-trend"><strong>No percentage is shown</strong> because ${esc(c.trend.reasons.map(trendReason).join("; "))}.</p>`}
    <h4 class="pr-h3">Causes</h4>${c.attribution.length ? `<table class="pr-table pr-stack"><thead><tr><th scope="col">Item</th><th scope="col">Cause</th><th scope="col">Earlier</th><th scope="col">Later</th><th scope="col">Difference</th></tr></thead><tbody>
      ${c.attribution.map((x) => `<tr><th scope="row">${x.id === "*" ? "Whole report" : esc(x.id)}</th>${cell("Cause", causeText(x.cause) + (x.reason ? `: ${words(x.reason)}` : ""))}${cell("Earlier", x.from)}${cell("Later", x.to)}${cell("Difference", x.delta)}</tr>`).join("")}</tbody></table>` : `<p>No differences.</p>`}
    ${c.unresolved.length ? `<h4 class="pr-h3">Not resolved</h4><ul class="pr-list" id="rp-unresolved">${c.unresolved.map((u) => `<li>${esc(u.id)}: ${esc(words(u.reason))}</li>`).join("")}</ul>` : ""}
    <div id="rp-excl">${excluded("from", "Left out of the earlier report")}${excluded("to", "Left out of the later report")}</div>
    <div class="pr-actions"><button type="button" class="pr-btn" data-save="csv">Download CSV</button><button type="button" class="pr-btn" data-save="json">Download JSON</button></div>
    <p class="pr-muted">Files are made on this device and contain what is shown here, including what was left out.</p>`;
  $("#rp-res-h").focus();
  for (const btn of out.querySelectorAll("[data-save]")) btn.addEventListener("click", () => {
    const stamp = { made_at: new Date().toISOString() }, kind = btn.dataset.save;
    const name = `defiscoring-comparison-${c.pinned.from.cutoff.slice(0, 10)}-${c.pinned.to.cutoff.slice(0, 10)}.${kind}`;
    download(name, kind === "csv" ? comparisonCSV(c, stamp) : comparisonJSON(c, stamp), kind === "csv" ? "text/csv" : "application/json");
    say("Comparison downloaded.");
  });
}

/* ---------------- reminder on this device ---------------- */

const reminderKey = () => `defiscoring.pro.reminder.v1:${lib.namespace}`;
const readReminder = () => { try { return JSON.parse(storage.getItem(reminderKey())); } catch { return null; } };
function writeReminder(r) {
  try { if (r) storage.setItem(reminderKey(), JSON.stringify(r)); else storage.removeItem(reminderKey()); return true; } catch { return false; }
}
function handled(r, key, text) {
  writeReminder({ ...r, handled: [...(r.handled || []), key].slice(-24) });
  renderDue(); renderReminder(); say(text);
  $("#rp-remind-h").tabIndex = -1; $("#rp-remind-h").focus();
}
function renderDue() {
  const r = readReminder(), due = dueReminder(r, Date.now());
  if (!due) { draw($("#rp-due"), ""); return; }
  const last = drafts[0];
  draw($("#rp-due"), `<h2 class="pr-h">Your review for ${esc(due.key)} is due</h2><p>The period closed on ${when(due.cutoff)}. Nothing was prepared or sent.</p>
    <div class="pr-actions">${last ? `<button type="button" class="pr-btn pr-btn--primary" id="rp-dup">Start from “${esc(last.name)}”</button>` : ""}
    <button type="button" class="pr-btn" id="rp-done">Mark as done</button><button type="button" class="pr-btn" id="rp-skip">Skip this period</button></div>`);
  $("#rp-dup")?.addEventListener("click", () => {
    const d = lib.duplicate(last.id);
    if (!d.ok) return say("The report could not be copied. Your saved reports are unchanged.");
    handled(r, due.key, "A new draft was saved. Open it in Reports and refresh the figures.");
    drafts = usable(); renderCompare();
  });
  $("#rp-done").addEventListener("click", () => handled(r, due.key, "Marked as done."));
  $("#rp-skip").addEventListener("click", () => handled(r, due.key, "This period was skipped."));
}
function renderReminder() {
  const r = readReminder();
  draw($("#rp-remind"), `<h2 class="pr-h" id="rp-remind-h">Remind me on this device</h2>
    <p class="pr-muted">Shown when you open this page on this device. No account data is sent and no message goes out.</p>
    ${!storage ? warn("This browser does not allow saved settings, so a reminder cannot be kept.") : r ? `<p><strong>${CADENCE[r.cadence]}</strong>, ${esc(r.tz)} · ${r.on ? "On" : "Paused"}</p>
      <div class="pr-actions"><button type="button" class="pr-btn" id="rp-toggle">${r.on ? "Pause" : "Resume"}</button><button type="button" class="pr-btn" id="rp-remove">Remove</button></div>`
    : `<label class="pr-label" for="rp-cad">How often</label><select class="pr-input" id="rp-cad">${cadences("monthly")}</select>
      <p class="pr-muted">Time zone: ${esc(zone)}</p><button type="button" class="pr-btn pr-btn--primary" id="rp-set">Set reminder</button>`}`);
  const now = () => new Date().toISOString();
  const keep = (next, text, focus) => { if (!writeReminder(next)) return say("The reminder could not be saved."); renderReminder(); renderDue(); say(text); $(focus)?.focus(); };
  $("#rp-set")?.addEventListener("click", () => keep({ cadence: $("#rp-cad").value, tz: zone, on: true, since: now(), handled: [] }, "Reminder set.", "#rp-toggle"));
  // A period that closed while the reminder was paused is not brought up later.
  $("#rp-toggle")?.addEventListener("click", () => keep({ ...r, on: !r.on, since: r.on ? r.since : now() }, r.on ? "Reminder paused." : "Reminder resumed.", "#rp-toggle"));
  $("#rp-remove")?.addEventListener("click", () => keep(null, "Reminder removed.", "#rp-set"));
}

/* ---------------- schedules on the server ---------------- */

const STATE = { active: "On", paused: "Paused", cancelled: "Cancelled" };
const OFFLINE = "The server could not be reached, so we cannot tell whether this was saved. Look at the list, then try again.";
// What the person chose stays chosen when the section is drawn again, after a failed request too.
const choice = { cadence: "monthly", template: "personal_risk_review" };

/** Section orders of saved reports that differ from the built-in templates: [layout id, label]. */
function ownLayouts() {
  const known = new Set(TEMPLATES.map((t) => layoutId(t.sections))), out = [];
  // The person's own templates first, then the orders of saved reports. A schedule keeps only the sections.
  const saved = lib.templates().templates.map((t) => [t, `Your template “${t.name}”`]);
  for (const [d, text] of [...saved, ...drafts.map((d) => [d, `Section order of “${d.name}”`])]) {
    const key = layoutId(layoutOf(d));
    if (!key || known.has(key) || out.length === 10) continue;
    known.add(key);
    out.push([key, text]);
  }
  return out;
}
const templateText = (id) => { const t = templateOf(id); return !t ? "" : t.own ? `Your own section order: ${t.sections.map((s) => SECTION_LABELS[s]).join(", ")}` : t.label; };
const draftLink = (p) => `<a class="pr-btn" style="display:inline-flex;align-items:center" href="/dashboard/reports/?scheduled=${encodeURIComponent(p.draft_id)}">Open draft for ${esc(p.period_key)}</a>`;
function draftLinks(x) {
  const all = x.periods.filter((p) => p.draft_id).reverse(), older = all.slice(3);
  return all.length ? `<div class="pr-actions">${all.slice(0, 3).map(draftLink).join("")}</div>${older.length ? `<details><summary>Older drafts (${older.length})</summary><div class="pr-actions">${older.map(draftLink).join("")}</div></details>` : ""}` : "";
}
const missedText = (x) => (x.missed.length ? `<br><span class="pr-state pr-state--warn">Not prepared for ${esc(x.missed.join(", "))}${x.missed_earlier ? ` and ${x.missed_earlier} earlier` : ""}</span>` : "");

/** `focus` lists where focus goes, first match wins. `done` is what has just succeeded. */
async function renderServer(message = "", focus = [], done = "") {
  const land = () => { const to = focus.map((f) => $(f)).find(Boolean); if (to) { if (!to.matches("button")) to.tabIndex = -1; to.focus(); } };
  const reload = async () => { if (await renderServer("", ["#rp-again", "#rp-server-h"])) say("Schedules loaded."); };
  const again = `<button type="button" class="pr-btn" id="rp-again">Try again</button>`;
  const head = `<h2 class="pr-h" id="rp-server-h">Prepare a draft for me</h2>`;
  const [s, k] = await Promise.all([api.call("GET", "/schedules"), api.call("GET", "/consents")]);
  if (!s.ok) {
    draw($("#rp-server"), `${head}${message}<p>${esc(done ? `${done} The list could not be loaded.` : s.error === "feature_disabled" ? "Schedules on our servers are not switched on yet. The reminder above works without them." : message ? "The list could not be loaded either." : s.message)}</p>${s.error === "feature_disabled" ? "" : again}`);
    $("#rp-again")?.addEventListener("click", reload);
    land();
    return false;
  }
  const scope = k.ok ? k.body.scopes.find((x) => x.scope === "sync") : null;
  const consent = k.ok && k.body.receipts.some((r) => r.scope === "sync" && !r.book_id && !r.revoked_at);
  const rows = s.body.schedules;
  draw($("#rp-server"), `${head}<p class="pr-muted">Our server saves one empty draft when a period closes. You still build, check and send the report yourself. Nothing is watched in between.</p>${message}
    ${!scope ? warn("The permission could not be read, so schedules cannot be changed right now.") + again : consent ? `<p class="pr-ok">You allow saved drafts on our servers. <button type="button" class="pr-btn" id="rp-revoke">Withdraw permission</button></p>`
      : `<p>${esc(scope.text)}</p><button type="button" class="pr-btn" id="rp-consent">I agree</button>`}
    <ul class="pr-list" id="rp-schedules">${rows.map((x) => { const t = x.state === "active" ? nextPeriodOf(Date.now(), x.cadence, x.tz) : null; const skipped = t && x.periods.some((p) => p.period_key === t.key && p.state === "skipped");
      return `<li data-id="${esc(x.schedule_id)}"><strong>${esc(CADENCE[x.cadence])}</strong>, ${esc(x.tz)} · ${esc(STATE[x.state])}${x.paused_reason ? ` (${esc(errorText(x.paused_reason))})` : ""}<br>
      ${esc(templateText(x.template_id))}<br>Last draft: ${x.last_success_cutoff ? when(x.last_success_cutoff) : "none yet"}${missedText(x)}${skipped ? `<br>${esc(t.key)} will be skipped` : ""}
      ${draftLinks(x)}${x.state === "cancelled" ? "" : `<div class="pr-actions">${x.state === "active" ? `<button type="button" class="pr-btn" data-act="pause">Pause</button>${t && !skipped ? `<button type="button" class="pr-btn" data-act="skip" data-period="${esc(t.key)}">Skip ${esc(t.key)}</button>` : ""}` : `<button type="button" class="pr-btn" data-act="resume">Resume</button>`}<button type="button" class="pr-btn" data-act="cancel">Cancel schedule</button></div>`}</li>`; }).join("")}</ul>
    ${consent ? `<label class="pr-label" for="rp-scad">How often</label><select class="pr-input" id="rp-scad">${cadences(choice.cadence)}</select>
      <label class="pr-label" for="rp-tpl">Template</label><select class="pr-input" id="rp-tpl" aria-describedby="rp-tpl-d">${options([...TEMPLATES.map((t) => [t.id, t.label]), ...ownLayouts()], choice.template)}</select>
      <p class="pr-muted" id="rp-tpl-d">From your own template or a saved report only the order of sections is sent, without its name, settings or figures.</p><p class="pr-muted">Time zone: ${esc(zone)}</p><button type="button" class="pr-btn pr-btn--primary" id="rp-add">Add schedule</button>` : ""}`);
  $("#rp-again")?.addEventListener("click", reload);
  const act = async (btn, method, path, body, done) => {
    btn.disabled = true;
    const same = btn.id ? `#${btn.id}` : `#rp-schedules [data-id="${btn.closest("li").dataset.id}"] [data-act="${btn.dataset.act}"]`;
    const r = await api.call(method, path, body);
    // After a failure focus returns to the same button, so trying again is one key press.
    if (r.ok) { await renderServer("", ["#rp-again", "#rp-server-h"], done); say(done); }
    else await renderServer(warn(r.error === "offline" ? OFFLINE : r.message), [same, "#rp-again", "#rp-server-h"]);
  };
  $("#rp-consent")?.addEventListener("click", (e) => act(e.currentTarget, "POST", "/consents", { scope: "sync", text_digest: scope.text_digest }, "Permission given."));
  $("#rp-revoke")?.addEventListener("click", (e) => act(e.currentTarget, "DELETE", "/consents/sync", undefined, "Permission withdrawn. Schedules pause at the next run."));
  $("#rp-scad")?.addEventListener("change", (e) => { choice.cadence = e.target.value; });
  $("#rp-tpl")?.addEventListener("change", (e) => { choice.template = e.target.value; });
  $("#rp-add")?.addEventListener("click", (e) => {
    const t = templateOf($("#rp-tpl").value);
    act(e.currentTarget, "POST", "/schedules", { cadence: $("#rp-scad").value, tz: zone, ...(t.own ? { layout: t.sections } : { template_id: t.id }) }, "Schedule added.");
  });
  for (const b of document.querySelectorAll("#rp-schedules [data-act]")) b.addEventListener("click", () =>
    act(b, "POST", `/schedules/${encodeURIComponent(b.closest("li").dataset.id)}/state`, { action: b.dataset.act, period_key: b.dataset.period }, { pause: "Schedule paused.", resume: "Schedule resumed.", skip: "That period will be skipped.", cancel: "Schedule cancelled." }[b.dataset.act]));
  land();
  return true;
}

const usable = () => lib.list().drafts.filter((d) => d.input && d.revision_digest);
account = await memberId();
lib = createLibrary({ storage, accountId: account || "this-device" });
drafts = usable();
renderDue(); renderCompare(); renderReminder(); renderServer();
