// assets/js/pro/reports-app.js
// ----------------------------------------------------------------------------
// The Reports page (/dashboard/reports/, #743, #776–#778). Library, composer,
// preview and local export over the shared modules. Report content never
// leaves the browser. Capabilities are read from GET /api/v2/reports/capabilities.
// Only an optional commentary permission check sends the frozen revision digest.
// Capability errors retain the authorized local report workflow.
//
// Hand-off contract for deep links: another page writes a revision input to
// sessionStorage["defiscoring.pro.handoff"] = { schema: "report-handoff/1", view, input }
// (assets/js/pro/handoff.js builds it for the portfolio page) and links to
// /dashboard/reports/?from=<source>. The page reads it once and clears it.
//
// /dashboard/reports/?scheduled=<draft id> opens a draft that a schedule
// prepared (#782): the server is asked first whether this person may still open
// it, then the report is built here from figures saved on this device.
// ----------------------------------------------------------------------------

import { buildRevision, usableRate } from "./revision.js";
import { createLibrary, draftFromView, TEMPLATES } from "./library.js";
import { defaultLayout, moveSection, setNotes, addNotesSection, setSettings, previewModel, normalizeLayout, staleEvidence, SECTION_LABELS } from "./composer.js";
import { toJSON, toCSV, toPrintHTML, filenameFor, deliver, browserDownload, esc } from "./export.js";
import { dateText } from "./readable.js";
import { resolveCapabilities, DENIAL_REASONS } from "./capabilities.js";
import { SAMPLE_INPUT, SAMPLE_LABEL } from "./sample.js";
import { canRefresh, readRefresh, SAMPLE_BOOK_ID, writeRefresh } from "./handoff.js";
import { outputItems } from "./news-sources.js";
import { reviewNewsReportSection } from "./news-impact.js";
import { createClient, revisionFromDraft } from "./client-work.js";
import { beforeClose, buildScheduled, figuresFor, PERSONAL, templateOf, withScenarios } from "./scheduled-draft.js";
import { SOURCES, ITEMS, fixtureLicenceCheck } from "./news-samples.js";
import { reportPacket, PACKET_WARNING } from "./report-packet.js";
import { mountPacketCheck } from "./packet-check.js";

const $ = (sel, root = document) => root.querySelector(sel);
const root = $("#pro-reports");
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };

const state = { caps: null, account: null, lib: null, draft: null, revision: null, layout: null, model: null, mode: "current", audience: "owner", currency: "USD",
  shown: false, opened: "", unsaved: null, accepted: null, includeCommentary: false, commentaryAvailable: false };
let frameReady;

// Everything the page keeps for the open report. Each report starts from its own values, never from the last one's.
function draftState(d, over) {
  const book = d.input || SAMPLE_INPUT;
  // The saved digest must still rebuild from the saved report: then its figures were shown on this device.
  const saved = ["previewed", "exported"].includes(d.status) ? revisionFromDraft({ ...d, input: book }) : { ok: false };
  return { model: null, revision: null, accepted: null, includeCommentary: false, unsaved: null, resumed: false, handed: false, refreshed: false, changes: [], shown: saved.ok, audience: "owner",
    currency: /^[A-Z]{3}$/.test(d.currency) ? d.currency : book.currency,
    // A report last previewed as historical opens as historical: its saved digest says which.
    mode: (saved.revision?.mode || book.mode) === "historical" ? "historical" : "current", ...over };
}
/** The built-in sample here, and the sample book that the Risk inbox, Flows and Dossiers pages hand over. */
const isSample = () => !state.draft.input || state.draft.input.book_id === SAMPLE_BOOK_ID;
const sampleNote = () => `Simulated sample dated ${(state.draft.input || SAMPLE_INPUT).cutoff.slice(0, 10)}. Not a real wallet and not current.`;
/** A real book past the age limit. A sample keeps its own fixed date and says so instead. */
const outOfDate = () => !isSample() && !!state.revision && staleEvidence(state.revision, { now: new Date().toISOString() }).length > 0;

/* ---------------- capabilities ---------------- */

async function loadCapabilities(revisionDigest) {
  try {
    const endpoint = "/api/v2/reports/capabilities" + (revisionDigest ? `?revision=${encodeURIComponent(revisionDigest)}` : "");
    const res = await fetch(endpoint, { credentials: "include", headers: { accept: "application/json" } });
    if (res.status === 401) return { signedIn: false, caps: resolveCapabilities({}) };
    if (!res.ok) throw new Error(String(res.status));
    const caps = await res.json();
    return { signedIn: true, caps, accountId: caps.account_ref || null };
  } catch {
    // Server unreachable or route not yet deployed: plan unknown, nothing new starts;
    // drafts already authorized on this device stay usable.
    return { signedIn: true, unknown: true, caps: resolveCapabilities({ account: { id: "local", plan: null } }) };
  }
}
async function accountId() {
  try {
    const r = await fetch("/api/auth/me", { credentials: "include" });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.user?.id || j?.id || null;
  } catch { return null; }
}
const allowed = (a) => state.caps?.allowed.includes(a);
// A report whose figures were shown on this device stays usable here when the plan lapses, whatever its layout.
const preservedLocal = () => !!state.revision && state.shown;

function renderCaps() {
  const el = $("#pro-caps");
  const rows = [
    ["Create, save and reopen drafts", "create"], ["Preview", "render_preview"], ["Personal PDF", "export_pdf"],
    ["Personal CSV", "export_csv"], ["Personal JSON", "export_json"], ["Sync across devices", "sync"],
    ["Client review", "client_review"], ["Signed issued copies", "sign"], ["Archive", "archive"], ["Share", "share"],
  ];
  // What no plan can open yet is folded away; what this account is refused for another reason stays in sight.
  const later = rows.filter(([, a]) => !allowed(a) && state.caps.denied[a] === "feature_disabled"), now = rows.filter((r) => !later.includes(r));
  el.innerHTML = `<h2 class="pr-h">What this account can do</h2>
  ${state.unknownPlan ? `<p class="pr-warn" role="status">Your plan could not be confirmed. New reports are paused; drafts already previewed on this device stay available.</p>` : ""}
  ${now.length ? `<table class="pr-table"><caption class="sr-only">Report capabilities</caption><thead><tr><th scope="col">Action</th><th scope="col">Status</th></tr></thead><tbody>
  ${now.map(([label, a]) => `<tr><th scope="row">${label}</th><td>${allowed(a) ? "✓ Included" : `✕ ${esc(DENIAL_REASONS[state.caps.denied[a]] || "Not available")}`}</td></tr>`).join("")}
  </tbody></table>` : ""}
  ${later.length ? `<details class="pr-later"><summary>Not available yet (${later.length})</summary><ul>${later.map(([label]) => `<li>${label}</li>`).join("")}</ul></details>` : ""}
  <p class="pr-muted">Public research and the local RWA toolkit export keep their current access. Signing, archiving and sharing are separate permissions and are not part of any plan purchase.</p>`;
}

/* ---------------- library ---------------- */

function renderLibrary() {
  const el = $("#pro-library");
  const q = $("#pr-search")?.value || "";
  const res = state.lib.list({ q });
  const info = state.lib.storageInfo();
  const canCreate = allowed("create");
  el.innerHTML = `<h2 class="pr-h" id="pr-lib-h" tabindex="-1">Reports library</h2>
  <p class="pr-muted">Saved ${esc(info.location)}. Nothing is uploaded.</p>
  <div class="pr-templates" role="group" aria-labelledby="pr-tpl-h"><h3 class="pr-h3" id="pr-tpl-h">Start a report</h3>
  ${TEMPLATES.map((t) => `<button type="button" class="pr-btn" data-template="${t.id}" ${canCreate ? "" : "disabled aria-disabled=\"true\""}>${esc(t.label)}</button>`).join("")}
  ${canCreate ? "" : `<p class="pr-muted">${esc(DENIAL_REASONS[state.caps.denied.create] || "")} <a href="/pricing/#reports">See what Pro includes</a></p>`}
  </div>
  ${templateListHTML(canCreate)}
  <label class="pr-label" for="pr-search">Search by name, period, scope or revision</label>
  <input id="pr-search" class="pr-input" type="search" value="${esc(q)}" autocomplete="off">
  ${state.unsaved ? `<div class="pr-warn" id="pr-unsaved"><p>“${esc(state.unsaved.draft.name)}” has changes that are not saved.</p>
    <button type="button" class="pr-btn" id="pr-continue">Continue</button><button type="button" class="pr-btn" id="pr-drop">Drop changes</button></div>` : ""}
  ${!res.ok ? `<p class="pr-warn" role="alert">Local storage is unavailable (${esc(res.reason)}). You can still preview and export; drafts will not be saved.</p>` :
    res.drafts.length === 0 ? `<p class="pr-empty">No saved reports yet. Pick a template above; the sample book is simulated data.</p>` :
    `<ul class="pr-list" aria-label="Saved reports">${res.drafts.map((d) => `<li><button type="button" class="pr-link" data-open="${esc(d.id)}">${esc(d.name)}</button>
      <span class="pr-badge pr-badge--${esc(d.status)}">${esc(d.status)}</span> <span class="pr-muted">${esc(dateText((d.scope?.cutoff || "").slice(0, 10)))}${d.revision_digest ? " · " + esc(d.revision_digest.slice(7, 15)) : ""}</span></li>`).join("")}</ul>`}`;
  bindTemplateList();
  if (state.unsaved) {
    $("#pr-continue").onclick = () => { restoreUnsaved(); enter(); };
    $("#pr-drop").onclick = () => { state.unsaved = null; renderLibrary(); $("#pr-lib-h").focus(); say("Changes dropped"); };
  }
  // The list is redrawn on every key: put the caret back where it was.
  $("#pr-search").addEventListener("input", (e) => { const at = e.target.selectionStart; renderLibrary(); $("#pr-search").focus(); $("#pr-search").setSelectionRange(at, at); });
}

/* ---------------- personal templates ---------------- */

const TEMPLATE_ERRORS = { name_required: "Give the template a name.", name_taken: "You already have a template with that name.",
  storage_full: "Not saved: this browser's storage is full.", storage_denied: "Not saved: this browser blocks storage." };
const templateError = (r) => TEMPLATE_ERRORS[r.reason] || "That did not work. Your templates are unchanged.";

function templateListHTML(canCreate) {
  const mine = state.lib.templates().templates;
  if (!mine.length) return "";
  return `<h3 class="pr-h3" id="pr-mine-h" tabindex="-1">Your templates</h3><ul class="pr-list" aria-labelledby="pr-mine-h">${mine.map((t) => `<li data-mine="${esc(t.id)}">
    <button type="button" class="pr-btn" data-use="${esc(t.id)}" ${canCreate ? "" : "disabled"}>${esc(t.name)}</button>
    <button type="button" class="pr-btn" data-mine-rename aria-label="Rename template ${esc(t.name)}">Rename</button><button type="button" class="pr-btn" data-mine-delete aria-label="Delete template ${esc(t.name)}">Delete</button></li>`).join("")}</ul>
    <div id="pr-mine-status" role="status" class="pr-muted"></div>`;
}
/** Enter in a one-line field presses its button. */
const onEnter = (field, button) => { $(field).onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); $(button).click(); } }; };
function bindTemplateList() {
  const status = $("#pr-mine-status");
  const done = (text) => { renderLibrary(); ($("#pr-mine-h") || $("#pr-lib-h")).focus(); say(text); };
  root.querySelectorAll("[data-mine]").forEach((li) => {
    const id = li.dataset.mine, name = $("[data-use]", li).textContent;
    $("[data-mine-rename]", li).onclick = () => {
      status.innerHTML = `<label class="pr-label" for="pr-mine-name">New name</label><input id="pr-mine-name" class="pr-input" maxlength="60"><button type="button" class="pr-btn" id="pr-mine-ok">Save name</button><button type="button" class="pr-btn" id="pr-mine-no">Cancel</button><p id="pr-mine-error"></p>`;
      $("#pr-mine-name").value = name; $("#pr-mine-name").focus();
      onEnter("#pr-mine-name", "#pr-mine-ok");
      $("#pr-mine-no").onclick = () => done("Name unchanged");
      $("#pr-mine-ok").onclick = () => {
        const r = state.lib.renameTemplate(id, $("#pr-mine-name").value);
        if (r.ok) done("Template renamed"); else $("#pr-mine-error").textContent = templateError(r);
      };
    };
    $("[data-mine-delete]", li).onclick = () => {
      status.innerHTML = `<p>Delete the template “${esc(name)}”? Your reports stay as they are.</p><button type="button" class="pr-btn" id="pr-mine-yes">Delete template</button><button type="button" class="pr-btn" id="pr-mine-no">Keep it</button>`;
      $("#pr-mine-no").focus();
      $("#pr-mine-no").onclick = () => done("Template kept");
      $("#pr-mine-yes").onclick = () => { const r = state.lib.deleteTemplate(id); if (r.ok) done("Template deleted"); else status.textContent = templateError(r); };
    };
  });
}
/** The layout and settings of a personal template or an earlier report, put on the open report. Returns what did not carry over, in words. */
function useLayout(from) {
  const said = [];
  const t = TEMPLATES.find((x) => x.id === from.template_id) || TEMPLATES[0];
  state.draft = { ...state.draft, template_id: t.id, scenarios: Array.isArray(from.scenarios) ? from.scenarios : [], output_mode: from.output_mode };
  // A period label belongs to one report's dates, so the open report keeps its own.
  state.layout = setSettings(normalizeLayout(from.layout), { period: state.layout.settings.period });
  if (from.parent_revision && from.layout?.settings?.period) said.push(`The period label “${from.layout.settings.period}” was not copied, because the data has a new date.`);
  if (state.draft.notes?.length && !(state.layout.notes_enabled && state.layout.sections.includes("notes"))) said.push("It has notes turned off, so your notes are not shown. They are kept: tick Include notes to show them.");
  const book = state.draft.input || SAMPLE_INPUT;
  // A saved currency applies only where this book has a dated rate for it.
  state.currency = usableRate(book.fx?.[from.currency]?.rate) ? from.currency : book.currency;
  if (from.currency && from.currency !== state.currency) said.push(`Amounts are in ${state.currency}, because this data has no dated ${from.currency} rate.`);
  return said;
}

/* ---------------- composer + preview ---------------- */

function freeze() {
  const input = state.draft.input || SAMPLE_INPUT;
  const r = buildRevision({ ...JSON.parse(JSON.stringify(input)), sections: state.layout.sections, scenarios: state.draft.scenarios?.length ? state.draft.scenarios : input.scenarios, mode: state.mode, parent_revision: state.draft.parent_revision || input.parent_revision || null });
  if (!r.ok) {
    state.revision = null;
    state.model = null;
    renderPreview();
    console.warn("[reports] the report cannot be built:", r.error, r.field || "");
    const why = "This report cannot be built from its data. Nothing was changed. You can go back to the library and start another report.";
    $("#pro-preview").innerHTML = `<h2 class="pr-h">Preview</h2><p class="pr-warn" id="pr-freeze-error">${esc(why)}</p>`;
    say(why);
    return false;
  }
  state.revision = r.revision;
  return true;
}

function renderComposer() {
  const el = $("#pro-composer");
  root.classList.toggle("has-draft", !!state.draft);
  if (!state.draft) { el.innerHTML = ""; el.hidden = true; return; }
  el.hidden = false;
  const L = state.layout;
  const notesOn = L.notes_enabled && L.sections.includes("notes");
  const mine = state.lib.templates().templates;
  el.innerHTML = `<h2 class="pr-h" id="pr-comp-h" tabindex="-1">${esc(state.draft.name)}</h2>
  <p class="pr-muted">${isSample() ? esc(SAMPLE_LABEL) + " · " : ""}Cutoff ${esc(dateText((state.draft.input || SAMPLE_INPUT).cutoff))}${state.draft.scope?.excluded?.length ? ` · ${state.draft.scope.excluded.length} excluded row(s) carried from the view` : ""}</p>
  ${state.refreshed ? `<p class="pr-muted" id="pr-refreshed">New report with newer data. It is linked to the earlier report, which is unchanged. Save it to keep it.${state.draft.notes?.length ? " Your notes were copied: check them against the new figures." : ""}</p>` : ""}
  ${state.changes.length ? `<p class="pr-muted" id="pr-changes">${esc(state.changes.join(" "))}</p>` : ""}
  <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pr-preview-btn">Preview report</button>
  <button type="button" class="pr-btn" id="pr-save">Save draft</button><button type="button" class="pr-btn" id="pr-dup">Duplicate</button>
  <button type="button" class="pr-btn" id="pr-discard">Discard…</button><button type="button" class="pr-btn" id="pr-close">Back to library</button></div>
  <div id="pr-save-status" role="status" class="pr-muted"></div>
  <div id="pr-wallet-summary"></div>
  <fieldset class="pr-fieldset"><legend>Report settings</legend>
   <label class="pr-label" for="pr-name">Name in your library</label><input id="pr-name" class="pr-input" value="${esc(state.draft.name)}" maxlength="120">
   <label class="pr-label" for="pr-title">Title (optional)</label><input id="pr-title" class="pr-input" value="${esc(L.settings.title)}" maxlength="140">
   <label class="pr-label" for="pr-period">Period label</label><input id="pr-period" class="pr-input" value="${esc(L.settings.period)}" maxlength="40">
   <label class="pr-label" for="pr-unit">Unit</label><select id="pr-unit" class="pr-input">${[["1", "Units"], ["1000", "Thousands"], ["1000000", "Millions"]].map(([v, t]) => `<option value="${v}" ${L.settings.unit === v ? "selected" : ""}>${t}</option>`).join("")}</select>
   <label class="pr-label" for="pr-paper">Paper</label><select id="pr-paper" class="pr-input">${["A4", "Letter"].map((p) => `<option ${L.settings.paper === p ? "selected" : ""}>${p}</option>`).join("")}</select>
   <label class="pr-label" for="pr-ccy">Currency</label><select id="pr-ccy" class="pr-input">${[...new Set(["USD", "EUR", "GBP", (state.draft.input || SAMPLE_INPUT).currency, state.currency])].map((c) => `<option ${state.currency === c ? "selected" : ""}>${c}</option>`).join("")}</select>
   <label class="pr-check"><input type="checkbox" id="pr-logo" ${L.settings.logo_placeholder ? "checked" : ""}> Leave a marked space for a logo (no image is added)</label>
   <label class="pr-check"><input type="checkbox" id="pr-notes" ${notesOn ? "checked" : ""}> Include notes (commentary, kept apart from computed figures)</label>
   <div id="pr-note-fields" ${notesOn ? "" : "hidden"}>
    <label class="pr-label" for="pr-note-share">Your note for recipients</label><textarea id="pr-note-share" class="pr-input" rows="3" maxlength="4000"></textarea>
    <label class="pr-label" for="pr-note-own">Your private note</label><textarea id="pr-note-own" class="pr-input" rows="3" maxlength="4000"></textarea>
    <p class="pr-muted" id="pr-note-rule"></p>
   </div>
   <label class="pr-check"><input type="checkbox" id="pr-recipient" ${state.audience === "recipient" ? "checked" : ""}> Preview as recipient (owner-only notes and restricted values removed)</label>
  </fieldset>
  <fieldset class="pr-fieldset"><legend>Your templates</legend>
   ${mine.length ? `<label class="pr-label" for="pr-tpl-pick">Use a saved layout on this report</label><select id="pr-tpl-pick" class="pr-input">${mine.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("")}</select>
   <button type="button" class="pr-btn" id="pr-tpl-use">Use this template</button>` : ""}
   <label class="pr-label" for="pr-tpl-name">Save this layout and these settings as</label><input id="pr-tpl-name" class="pr-input" maxlength="60" autocomplete="off">
   <button type="button" class="pr-btn" id="pr-tpl-save">Save template</button>
   <p class="pr-muted">Kept in this browser only. A template holds no figures, no notes and no period label.</p><div id="pr-tpl-status" role="status" class="pr-muted"></div>
  </fieldset>
  <h3 class="pr-h3" id="pr-sec-h">Section order</h3>
  <p class="pr-muted" id="pr-sec-help">Use the buttons, or Alt+↑ / Alt+↓ on a section, to reorder. Figures do not change.</p>
  <ol class="pr-sections" aria-labelledby="pr-sec-h" aria-describedby="pr-sec-help">${L.sections.map((s, i) => `<li tabindex="0" data-sec="${s}"><span>${esc(SECTION_LABELS[s])}</span>
   <span><button type="button" class="pr-mini" data-move="${s}" data-d="-1" aria-label="Move ${esc(SECTION_LABELS[s])} up" ${i === 0 ? "disabled" : ""}>↑</button>
   <button type="button" class="pr-mini" data-move="${s}" data-d="1" aria-label="Move ${esc(SECTION_LABELS[s])} down" ${i === L.sections.length - 1 ? "disabled" : ""}>↓</button></span></li>`).join("")}</ol>`;
  bindComposer();
  renderWalletSummary(); renderNoteRule();
}
function renderNoteRule() {
  const el = $("#pr-note-rule");
  if (el) el.textContent = "Notes are your own words and never change a figure. " + (state.model?.status === "withheld"
    ? "This report is withheld, so both notes are left out of the page and of every file. They stay saved with the report."
    : "The private note is only in your own CSV and JSON files, not on the printed page and not in a recipient's copy.");
}

function bindComposer() {
  // Focus alone may centre a tall preview and push its label off a small screen.
  $("#pr-preview-btn").onclick = () => { doPreview(); $("#pro-preview").focus(); $("#pro-preview .pr-h")?.scrollIntoView({ block: "nearest" }); };
  $("#pr-save").onclick = saveDraft;
  const status = $("#pr-save-status");
  $("#pr-name").onchange = (e) => {
    const name = e.target.value.trim();
    if (!name) { e.target.value = state.draft.name; status.textContent = "A report needs a name."; return; }
    const clean = !isUnsaved.edits();
    state.draft = { ...state.draft, name };
    $("#pr-comp-h").textContent = name;
    // Only the name of a saved report changes; other edits still wait for Save.
    if (state.draft.id) {
      const r = state.lib.rename(state.draft.id, name);
      status.textContent = r.ok ? "Renamed." : "The new name was not saved. Save the report to try again.";
      if (r.ok && clean) state.opened = signature();
      if (r.ok) renderLibrary();
    }
  };
  $("#pr-dup").onclick = () => {
    if (!state.draft.id || isUnsaved()) { status.textContent = "Save this report first, then duplicate it."; return; }
    const r = state.lib.duplicate(state.draft.id);
    if (r.ok) { openDraft(r.draft.id); say("Duplicated as a new draft"); } else status.textContent = "The copy could not be saved. Your report is unchanged.";
  };
  $("#pr-discard").onclick = () => {
    status.innerHTML = `<p>${state.draft.id ? "Discard this report? The saved copy cannot be brought back." : "Discard this report? It was never saved."}</p><button type="button" class="pr-btn" id="pr-discard-yes">Discard report</button><button type="button" class="pr-btn" id="pr-discard-no">Keep it</button>`;
    $("#pr-discard-no").focus();
    $("#pr-discard-no").onclick = () => { status.textContent = ""; $("#pr-discard").focus(); };
    $("#pr-discard-yes").onclick = () => {
      const r = state.draft.id ? state.lib.discard(state.draft.id, { confirm: state.draft.id }) : { ok: true };
      if (!r.ok) { status.textContent = "The report could not be discarded. It is still saved."; return; }
      state.opened = null;
      leave(); say("Report discarded");
    };
  };
  $("#pr-close").onclick = leave;
  // An open preview, and so every export, follows each change at once, text while it is typed.
  const show = () => { if (state.model) projectPreview(false, true); };
  const upd = (patch) => { state.layout = setSettings(state.layout, patch); show(); };
  $("#pr-title").oninput = (e) => upd({ title: e.target.value });
  $("#pr-period").oninput = (e) => upd({ period: e.target.value });
  const updated = () => { if ($("#pr-doc")) say("Preview updated"); };
  $("#pr-title").onchange = $("#pr-period").onchange = updated;
  $("#pr-unit").onchange = (e) => { state.layout = setSettings(state.layout, { unit: e.target.value }); doPreview(); };
  $("#pr-paper").onchange = (e) => { upd({ paper: e.target.value }); updated(); };
  $("#pr-logo").onchange = (e) => { upd({ logo_placeholder: e.target.checked }); updated(); };
  $("#pr-ccy").onchange = (e) => { state.currency = e.target.value; doPreview(); };
  $("#pr-notes").onchange = (e) => {
    const on = e.target.checked, add = on && !state.layout.sections.includes("notes");
    state.layout = setNotes(add ? addNotesSection(state.layout) : state.layout, on);
    if (add) { renderComposer(); $("#pr-notes").focus(); } else $("#pr-note-fields").hidden = !on;
    doPreview(!add);
    if (add) say("A Notes section was added to this report");
  };
  for (const [sel, id, visibility] of [["#pr-note-share", "note_recipient", "recipient"], ["#pr-note-own", "note_private", "owner"]]) {
    const kept = Array.isArray(state.draft.notes) ? state.draft.notes : [];
    $(sel).value = String(kept.find((n) => n?.id === id)?.text ?? "");
    $(sel).oninput = (e) => {
      const rest = (Array.isArray(state.draft.notes) ? state.draft.notes : []).filter((n) => n?.id !== id);
      state.draft = { ...state.draft, notes: e.target.value.trim() ? [...rest, { id, text: e.target.value, visibility }] : rest };
      show();
    };
  }
  $("#pr-tpl-save").onclick = () => {
    const { template_id, scenarios, output_mode } = state.draft;
    const r = state.lib.saveTemplate({ name: $("#pr-tpl-name").value, template_id, scenarios, output_mode, layout: setSettings(state.layout, { period: "" }), currency: state.currency });
    if (r.ok) { renderComposer(); renderLibrary(); $("#pr-tpl-pick").value = r.template.id; $("#pr-tpl-pick").focus(); }
    $("#pr-tpl-status").textContent = r.ok ? `Saved “${r.template.name}”. Start a report from it in the library.` : templateError(r);
  };
  onEnter("#pr-tpl-name", "#pr-tpl-save");
  if ($("#pr-tpl-use")) $("#pr-tpl-use").onclick = () => {
    const t = state.lib.templates().templates.find((x) => x.id === $("#pr-tpl-pick").value);
    if (!t) return;
    const open = !!state.model;
    const said = useLayout(t);
    renderComposer(); if (open) doPreview(false);
    $("#pr-tpl-pick").value = t.id; $("#pr-tpl-use").focus();
    $("#pr-tpl-status").textContent = `This report now uses “${t.name}”. ${said.join(" ")}`.trim();
  };
  $("#pr-recipient").onchange = (e) => { state.audience = e.target.checked ? "recipient" : "owner"; doPreview(); };
  const move = (id, d) => {
    const r = moveSection(state.layout, id, d);
    if (!r.moved) return;
    state.layout = r; renderComposer(); doPreview(false);
    say(r.announce);
    $(`[data-sec="${id}"]`)?.focus();
  };
  root.querySelectorAll("[data-move]").forEach((b) => (b.onclick = () => move(b.dataset.move, Number(b.dataset.d))));
  root.querySelectorAll("[data-sec]").forEach((li) => li.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); move(li.dataset.sec, e.key === "ArrowUp" ? -1 : 1); }
  }));
}

function doPreview(announce = true) {
  const deny = () => {
    state.model = null;
    renderWalletSummary();
    $("#pro-preview").innerHTML = `<p class="pr-warn" role="alert">${esc(DENIAL_REASONS[state.caps.denied.render_preview] || "Preview is not available.")}</p>`;
  };
  if (!freeze()) return;
  if (!allowed("render_preview") && !state.shown) { state.revision = null; return deny(); }
  projectPreview(announce);
}

function projectPreview(announce, docOnly = false) {
  const template = TEMPLATES.find((t) => t.id === state.draft.template_id);
  const output_mode = state.draft.output_mode === "exceptions_only" ? "exceptions_only" : template?.output_mode;
  const m = previewModel(state.revision, state.layout, { output_mode, audience: state.audience, mode: state.mode, currency: state.currency, restricted_fields: state.audience === "recipient" ? ["quantity"] : [],
    notes: state.draft.notes, ...(isSample() ? { simulated: sampleNote() } : {}),
    // Age is checked against the clock only for a report that presents itself as current.
    ...(!isSample() && state.mode === "current" ? { now: new Date().toISOString() } : {}),
    commentary: state.accepted, include_commentary: state.includeCommentary,
    ...(state.resumed ? { freshnessAt: new Date().toISOString() } : {}) });
  const was = state.model?.status;
  state.model = withCurrentNewsRights(m);
  if (m.status === "ready" || m.status === "withheld") state.shown = true;
  // Title, period, paper, logo and notes show only inside the document: keep the panel and its buttons in place.
  if (docOnly && was === m.status) { if ($("#pr-doc")) { showDocument(state.model); $("#pr-export-status").textContent = ""; } } else renderPreview();
  if (announce) say(m.status === "ready" ? `Preview ready: ${m.output_label}` : m.message || m.status);
}

function withCurrentNewsRights(model) {
  if (!model.attachments?.some((section) => section.kind === "news_incident")) return model;
  const at = new Date().toISOString();
  return { ...model, attachments: model.attachments.map((section) => {
    if (section.kind !== "news_incident") return section;
    const allowed = outputItems({ sources: SOURCES }, ITEMS, "export", {
      audience: "recipient", territory: "EU", at, cutoff: section.as_of, licenceCheck: fixtureLicenceCheck,
    });
    return reviewNewsReportSection(section, allowed.items);
  }) };
}

function showDocument(m) {
  const frame = $("#pr-doc");
  frameReady = new Promise((ready) => frame.addEventListener("load", ready, { once: true }));
  frame.srcdoc = toPrintHTML(m);
}

function renderPreview() {
  const el = $("#pro-preview");
  const m = state.model;
  renderWalletSummary(); renderNoteRule();
  if (!m) { el.innerHTML = `<p class="pr-muted">Open or start a report to see its preview here.</p>`; return; }
  if (m.status === "choose_historical_or_refresh") {
    el.innerHTML = `<h2 class="pr-h">Preview</h2><p class="pr-warn" role="alert">${esc(m.message)}</p>
    <button type="button" class="pr-btn" id="pr-hist">Preview as dated historical report</button>${refreshHTML()}`;
    $("#pr-hist").onclick = () => { state.mode = "historical"; doPreview(); el.focus(); };
    bindRefresh();
    return;
  }
  if (m.status === "fx_unknown") { el.innerHTML = `<h2 class="pr-h">Preview</h2><p class="pr-warn" role="alert">${esc(m.message)}</p>`; return; }
  const canExport = (f) => allowed(`export_${f}`) || preservedLocal();
  el.innerHTML = `<h2 class="pr-h">Preview</h2>
  <p class="pr-mode pr-mode--${esc(m.output_mode)}"><strong>${esc(m.output_label)}</strong></p>
  ${m.simulated ? `<p class="pr-muted" id="pr-simulated">${esc(m.simulated)}</p>` : ""}
  <p class="pr-muted">Coverage ${esc(m.coverage.label)} · Cutoff ${esc(dateText(m.cutoff))} · ${esc(m.currency)} · Revision <code>${esc(m.revision_id)}</code></p>
  ${m.parent_revision ? `<p class="pr-muted">Previous revision <code>${esc(m.parent_revision)}</code></p>` : ""}
  ${m.freshness ? `<p class="${m.freshness.status === "stale" ? "pr-warn" : "pr-muted"}" id="pr-freshness" role="status" data-freshness="${esc(m.freshness.status)}">${esc(m.simulated && m.freshness.status === "stale" ? "The sample's source data is stale. It keeps its own date, and there is nothing to refresh." : m.freshness.message)}</p>` : ""}
  ${outOfDate() ? refreshHTML() : ""}
  <div class="pr-actions" role="group" aria-label="Export">
   ${["pdf", "csv", "json"].map((f) => `<button type="button" class="pr-btn" data-export="${f}" ${canExport(f) ? "" : "disabled"}>${f.toUpperCase()}</button>`).join("")}
  </div><div id="pr-export-status" role="status" class="pr-muted"></div>
  <details id="pr-packet"><summary>Offline packet for another tool</summary>
   <p class="pr-muted">A JSON file with this report's assets, loan inputs, wallet labels, evidence references and a checksum. A tool without a network can recompute the asset total and each health factor from it. Notes, wallet addresses and scenarios are left out.</p>
   <p class="pr-muted">${esc(PACKET_WARNING)}</p>
   <button type="button" class="pr-btn" data-export="packet" ${canExport("json") ? "" : "disabled"}>Download offline packet</button>
  </details>
  <iframe id="pr-doc" title="Report preview, ${esc(m.output_label)}" class="pr-doc" sandbox="allow-modals allow-same-origin"></iframe>`;
  showDocument(m);
  bindRefresh();
  root.querySelectorAll("[data-export]").forEach((b) => (b.onclick = () => doExport(b.dataset.export)));
}

// Newer data comes from the portfolio page's own hand-off; this page never reads a wallet.
function refreshHTML() {
  if (!allowed("create")) return `<p class="pr-muted" id="pr-refresh-how">This report stays available here. A new report with newer data is not available: ${esc(DENIAL_REASONS[state.caps.denied.create] || "your plan does not allow it now.")}</p>`;
  if (canRefresh(state.draft)) return `<button type="button" class="pr-btn" id="pr-refresh">Refresh into a new report</button>
    <p class="pr-muted" id="pr-refresh-how" role="status">Opens your portfolio to load newer data for the same wallet. This report stays unchanged.</p>`;
  const route = state.draft.origin?.route || "";
  return `<p class="pr-muted" id="pr-refresh-how">This page cannot load newer data for this report. Go to ${/^\/[a-z0-9]/i.test(route) ? `<a class="pr-link" href="${esc(route)}">the page it came from</a>` : "the page it came from"}, load the data again and create a new report there. This report stays unchanged.</p>`;
}
function bindRefresh() {
  const btn = $("#pr-refresh");
  if (btn) btn.onclick = () => {
    const how = $("#pr-refresh-how");
    if (isUnsaved()) { how.textContent = "Save this report first, so that it stays here unchanged. Then refresh it."; $("#pr-save").focus(); return; }
    const parent_revision = state.draft.revision_digest || state.revision.digest;
    let store = null;
    try { store = sessionStorage; } catch { /* storage blocked */ }
    if (!writeRefresh(store, { draft_id: state.draft.id, book_id: state.draft.input.book_id, parent_revision })) {
      how.textContent = "This browser blocks the storage this needs. Open your portfolio and create a new report there; it will not be linked to this one."; return;
    }
    location.href = "/dashboard/portfolio/";
  };
}

function renderWalletSummary() {
  const el = $("#pr-wallet-summary");
  if (!el) return;
  const m = state.model;
  if (!m?.wallet_scope) { el.replaceChildren(); return; }
  const { accounts, counts } = m.wallet_scope;
  const breaches = m.scenarios.find((s) => s.id === "baseline")?.markets.filter((row) => row.breach) ?? [];
  const prior = state.commentaryAvailable && m.status === "ready" && m.audience === "owner" && allowed("render_preview");
  el.innerHTML = `<section class="pr-scope" aria-labelledby="pr-scope-title">
    <h3 class="pr-h3" id="pr-scope-title">Frozen wallet scope</h3>
    <p class="pr-muted">${counts.included} included · ${counts.excluded} excluded · ${counts.unread} unread</p>
    <ul class="pr-wallets">${accounts.map((a) => `<li>${esc(a.alias)} · ${esc(a.state)}</li>`).join("")}</ul>
    ${m.coverage.excluded ? `<p class="pr-muted">${m.coverage.excluded} excluded ${m.coverage.excluded === 1 ? "position" : "positions"}</p>` : ""}
    ${breaches.map((row) => `<p class="pr-warn">${esc(row.account || row.market)} below threshold · health factor ${esc(row.health_factor_display)}</p>`).join("")}
    ${prior ? `<label class="pr-check"><input type="checkbox" id="pr-prior-ai"${state.includeCommentary ? " checked" : ""}${m.commentary_refusal ? ' aria-describedby="pr-prior-ai-why"' : ""}> Include prior AI commentary</label>` : ""}
    ${prior && m.commentary_refusal ? `<p class="pr-warn" id="pr-prior-ai-why">${esc(m.commentary_refusal)}</p>` : ""}
  </section>`;
  const toggle = $("#pr-prior-ai");
  if (toggle) toggle.onchange = async () => {
    const checked = toggle.checked;
    if (checked) {
      toggle.disabled = true;
      if (!await refreshCommentary(m)) return;
    }
    state.includeCommentary = checked && !!state.accepted;
    projectPreview(false);
    ($("#pr-prior-ai") || $("#pr-preview-btn"))?.focus();
    $("#pr-prior-ai-why")?.scrollIntoView({ block: "nearest" });
    say(checked ? (state.model?.commentary ? "Prior authorized commentary included." : state.model?.commentary_refusal || "Prior commentary is unavailable.") : "Prior commentary removed. Portfolio figures stay the same.");
  };
}

// A current account-bound capabilities response authorizes optional text.
// The draft stores neither the commentary nor its authorization.
async function refreshCommentary(model) {
  const current = await loadCapabilities(model.revision_digest);
  if (state.model !== model) return false;
  const entitled = current.signedIn && !current.unknown && current.accountId && current.accountId === state.account
    && current.caps.allowed.includes("render_preview");
  state.accepted = entitled ? current.caps.accepted_commentary || null : null;
  if (!state.accepted) state.includeCommentary = false;
  return true;
}

/* ---------------- export ---------------- */

async function doExport(fmt) {
  // The data may have passed the age limit while the preview stayed open.
  if (state.mode === "current" && outOfDate()) {
    projectPreview(false, true);
    if (state.model.status === "choose_historical_or_refresh") { $("#pro-preview").focus(); return; }
  }
  let commentaryNotice = "";
  // A refusal is written to the file too, so it needs the same current authorization as the text.
  if (state.model?.commentary || state.model?.commentary_refusal) {
    if (!await refreshCommentary(state.model)) return;
    projectPreview(false);
    $(`[data-export="${fmt}"]`)?.focus(); // the preview was drawn again
    if (!state.model.commentary) commentaryNotice = " " + (state.model.commentary_refusal || "Prior commentary authorization could not be confirmed, so it was omitted.");
  }
  const m = withCurrentNewsRights(state.model);
  if (m !== state.model && JSON.stringify(m.attachments) !== JSON.stringify(state.model.attachments)) {
    state.model = m;
    renderPreview();
    if (fmt === "pdf") {
      $("#pr-export-status").textContent = "Source permissions changed. The preview is updated and ready to print." + commentaryNotice;
      return;
    }
  }
  const st = $("#pr-export-status");
  if (!m || !st) return;
  if (fmt === "pdf") {
    await frameReady;
    if (state.model !== m) return;
    const frame = $("#pr-doc");
    try {
      if (!frame?.contentWindow || typeof frame.contentWindow.print !== "function") throw new Error("no print");
      frame.contentWindow.focus(); frame.contentWindow.print();
      st.textContent = "Print dialog opened. Choose “Save as PDF”. If nothing appeared, use the on-screen preview or download the JSON." + commentaryNotice;
    } catch {
      st.textContent = "Printing is not available here. The on-screen preview above is the same document; you can also download CSV or JSON.";
    }
    return; // a print dialog never records delivery
  }
  const packet = fmt === "packet" ? reportPacket(m, state.revision) : null;
  if (packet && !packet.ok) { st.textContent = packet.reason; return; }
  const file = packet?.file ?? { name: filenameFor(m, fmt), mime: fmt === "csv" ? "text/csv;charset=utf-8" : "application/json", text: fmt === "csv" ? toCSV(m) : toJSON(m) };
  const r = await deliver({ download: browserDownload }, file);
  if (r.delivered) {
    st.textContent = `Downloaded ${file.name}.` + commentaryNotice;
    if (state.draft.id && state.lib) { state.draft = { ...state.draft, status: "exported", revision_digest: m.revision_digest }; state.lib.save(state.draft); }
  } else if (r.outcome === "requested") {
    st.textContent = `Download requested for ${file.name}. Check your browser downloads to confirm it was saved. Your draft is unchanged; retry or use the on-screen preview if needed.` + commentaryNotice;
  } else {
    st.textContent = "The download did not start. Your draft is unchanged. Retry, or read the on-screen preview.";
  }
}

/* ---------------- drafts ---------------- */

// What the person can change in the composer. A report differs from what was opened or last saved when this does.
const signature = () => JSON.stringify([state.draft.name, state.layout, state.currency, state.draft.notes || []]);
/** Unsaved work: edits, or a new report that was previewed or came from another page. */
function isUnsaved() {
  if (!state.draft || state.opened === null) return false;
  return isUnsaved.edits() || (!state.draft.id && !!(state.model || state.draft.input));
}
isUnsaved.edits = () => signature() !== state.opened;

// A report opened from the library has its own history entry, so Back returns to the library and Forward to the
// report. One handed over by another page has none: Back returns to that page (#809).
function enter() { if (!history.state?.report) history.pushState({ report: true }, ""); }
function leave() { if (history.state?.report) history.back(); else closeDraft(); }
function restoreUnsaved() {
  const u = state.unsaved;
  state.unsaved = null;
  Object.assign(state, u, { model: null, revision: null });
  renderComposer(); doPreview(false); renderLibrary();
  $("#pr-comp-h")?.focus();
}
window.addEventListener("popstate", (e) => {
  if (!e.state?.report) { if (state.draft) { state.last = state.draft.id; closeDraft(); } return; }
  if (state.unsaved) restoreUnsaved();
  else if (state.last && state.lib?.get(state.last)) openDraft(state.last);
});
window.addEventListener("beforeunload", (e) => {
  // An untouched report from another page can be made again there, so leaving it needs no question.
  // A refresh cannot: its link to the earlier report is read once.
  if (state.unsaved || (isUnsaved() && (isUnsaved.edits() || !state.handed || state.refreshed))) e.preventDefault();
});

function saveDraft() {
  const out = $("#pr-save-status");
  // Only a report whose figures were shown counts as previewed. Its digest is always the one of the layout saved here.
  state.draft = { ...state.draft, layout: state.layout, currency: state.currency, ...(!state.revision ? {} : state.shown ? { revision_digest: state.revision.digest, status: "previewed" } : { revision_digest: null, status: "draft" }) };
  const r = state.lib.save(state.draft);
  if (r.ok) { state.draft = r.draft; state.opened = signature(); out.textContent = `Saved on this device at ${new Date(r.draft.updated_at).toLocaleTimeString()}.`; renderLibrary(); }
  else out.textContent = `Not saved (${r.reason === "storage_full" ? "storage is full" : r.reason === "storage_denied" ? "this browser blocks storage" : "storage error"}). Export JSON to keep a copy, or retry.`;
}

// A hand-off must name its schema and carry a view and an input for the same
// book. Anything else is ignored rather than silently replaced by sample data.
function validHandoff(h) {
  return !!(h && typeof h === "object" && h.schema === "report-handoff/1" && h.view && h.input
    && Array.isArray(h.view.selected) && Array.isArray(h.input.positions) && h.view.book_id === h.input.book_id);
}

// `base` is a personal template or, for a refresh, the earlier report.
function startDraft(template, handoff, base) {
  const view = handoff?.view || { source: "sample", cutoff: SAMPLE_INPUT.cutoff, selected: SAMPLE_INPUT.positions.map((p) => ({ id: p.id, kind: "position", label: `${p.asset} (${p.kind})` })), excluded: [] };
  const d = draftFromView(view, { template });
  d.input = handoff?.input || null;
  Object.assign(state, draftState(d, { handed: !!handoff }));
  state.draft = d; state.layout = defaultLayout(d.layout.sections); state.layout = setNotes(state.layout, d.layout.notes_enabled);
  if (base) {
    state.changes = useLayout(base);
    Object.assign(state.draft, { name: base.name }, base.parent_revision ? { parent_revision: base.parent_revision, notes: base.notes } : {});
    state.refreshed = !!base.parent_revision;
  }
  state.layout.sections = withScenarios(state.layout.sections, d.input);
  state.opened = signature(); if (!handoff) enter();
  renderComposer();
  if (d.input?.wallet_scope) doPreview(false);
  else renderPreview();
  $("#pr-comp-h")?.focus();
}
function openDraft(id, unsaved) {
  const d = unsaved || state.lib.get(id);
  if (!d) return say("That draft is no longer available");
  Object.assign(state, draftState(d, { resumed: true }));
  state.draft = d; state.layout = normalizeLayout(d.layout || {});
  state.opened = signature(); enter();
  renderComposer(); doPreview(false);
  $("#pr-comp-h")?.focus();
}
function closeDraft() {
  if (isUnsaved()) state.unsaved = { draft: state.draft, layout: state.layout, mode: state.mode, audience: state.audience, currency: state.currency, resumed: state.resumed, handed: state.handed, refreshed: state.refreshed, changes: state.changes, shown: state.shown, opened: state.opened };
  state.draft = null; state.model = null; renderComposer(); renderPreview(); renderLibrary(); $("#pr-lib-h")?.focus();
}

/* ---------------- a draft prepared by a schedule (#782) ---------------- */

async function openScheduled(id) {
  const box = $("#pr-scheduled") || Object.assign(document.createElement("section"), { id: "pr-scheduled", className: "pr-card" });
  // The library works while the server is asked, so the answer may come when something else is open or being typed.
  // Then nothing is replaced and focus stays where it is.
  const busy = () => !!(state.draft || state.unsaved || document.activeElement?.matches("input,select,textarea"));
  const show = (title, html) => {
    const quiet = busy() && !box.contains(document.activeElement);
    box.setAttribute("aria-labelledby", "pr-sch-h");
    box.innerHTML = `<h2 class="pr-h" id="pr-sch-h" tabindex="-1">${esc(title)}</h2>${html}<p><a class="pr-link" href="/dashboard/report-periods/">Back to schedules</a></p>`;
    root.prepend(box);
    if (quiet) say(title); else $("#pr-sch-h").focus();
  };
  // One unsaved report at a time, here too.
  const unlessUnsaved = (go) => () => {
    if (state.unsaved) { $("#pr-continue").focus(); return say("Continue or drop your unsaved report first"); }
    if (isUnsaved()) { $("#pr-save").focus(); return say("Save or discard the report you have open first"); }
    go();
  };
  const r = await createClient((...a) => fetch(...a)).call("GET", `/drafts/${encodeURIComponent(id)}`);
  if (!r.ok) {
    const later = r.status === 0 || r.status >= 500;
    show("This draft did not open", `<p class="pr-warn">${esc(r.message)}</p><p class="pr-muted">Reports saved on this device are still in your library below.</p>${later ? `<button type="button" class="pr-btn" id="pr-sch-again">Try again</button>` : ""}`);
    if (later) $("#pr-sch-again").onclick = () => openScheduled(id);
    return;
  }
  const p = r.body.draft;
  const opened = (d, text) => {
    // Drop ?scheduled= so Back and a reload lead to the library, where the report now is.
    history.replaceState(history.state, "", location.pathname);
    box.remove();
    openDraft(d.id, d.id ? null : d);
    $("#pr-save-status").textContent = text;
  };
  const build = (source, from) => {
    const d = buildScheduled(p, source, { inside: from }), { days } = beforeClose(source, p);
    const kept = state.lib.save({ ...d, id: p.draft_id });
    const made = `Built on this device from figures of ${d.input.cutoff.slice(0, 10)}${from && days > 0 ? `, ${daysText(days)} before the period closed` : ""}. Check it before you use it. Nothing was approved or sent.`;
    opened(kept.ok ? kept.draft : d, kept.ok ? made : `${made} It is not saved yet: use Save draft.`);
  };
  const proceed = () => {
    const saved = state.lib.get(p.draft_id);
    if (saved) return opened(saved, "Opened from this device, as you last saved it.");
    if (!templateOf(p.template_id)) return show("This draft did not open", `<p class="pr-warn">Its template is not known here. Start a report from a template below.</p>`);
    const { inside, other } = figuresFor(state.lib.list().drafts, p);
    const early = inside.length === 1 && beforeClose(inside[0], p).early;
    if (inside.length === 1 && !early) return build(inside[0], true);
    const list = inside.length ? inside : other.slice(0, 5);
    const pick = list.map((d, i) => `<li><button type="button" class="pr-btn" data-figures="${i}">Use figures of ${esc(d.input.cutoff.slice(0, 10))}</button> <span class="pr-muted">from “${esc(d.name)}”</span></li>`).join("");
    const portfolio = `<p><a class="pr-link" href="/dashboard/portfolio/">Start a report from your portfolio today</a></p>`;
    if (early) show(`Your figures for ${p.period_key} are early`, `<p>The newest figures saved here are from ${daysText(beforeClose(inside[0], p).days)} before the period closed. The report would not show what changed after that.</p><ul class="pr-list">${pick}</ul>${portfolio}`);
    else if (inside.length) show(`Your draft for ${p.period_key}`, `<p>Figures of more than one book are saved for this period. Choose which one to use.</p><ul class="pr-list">${pick}</ul>`);
    else if (p.book_id !== PERSONAL) show(`No figures for ${p.period_key} on this device`, `<p>This draft is for a client. Reports saved on a device are not linked to a client yet, so it cannot be built here or on another device.</p>`);
    else show(`No figures for ${p.period_key} on this device`, `<p>The server keeps no figures, and none that you saved here are from this period. If you saved them on another device, open the draft there.</p>
    ${pick ? `<p>You can use other figures. The report then carries their date, not ${esc(p.period_key)}.</p><ul class="pr-list">${pick}</ul>` : ""}${portfolio}`);
    box.querySelectorAll("[data-figures]").forEach((b) => (b.onclick = unlessUnsaved(() => build(list[Number(b.dataset.figures)], inside.length > 0))));
  };
  if (!busy()) return proceed();
  show(`Your draft for ${p.period_key} is ready to open`, `<p>What you are working on stays open until you choose this.</p><button type="button" class="pr-btn" id="pr-sch-open">Open this draft</button>`);
  $("#pr-sch-open").onclick = unlessUnsaved(proceed);
}
const daysText = (n) => `${n} day${n === 1 ? "" : "s"}`;

/* ---------------- boot ---------------- */

async function boot() {
  const scheduled = new URLSearchParams(location.search).get("scheduled");
  const c = await loadCapabilities();
  state.caps = c.caps; state.unknownPlan = !!c.unknown;
  if (!c.signedIn) {
    root.innerHTML = `<p>Sign in to create reports. <a href="/account/?next=${encodeURIComponent("/dashboard/reports/" + (scheduled ? `?scheduled=${encodeURIComponent(scheduled)}` : ""))}">Sign in</a> · <a href="/pricing/#reports">What Pro reports include</a></p>`;
    mountPacketCheck(root);
    return;
  }
  const uid = (await accountId()) || "this-device";
  state.account = c.accountId || null;
  state.commentaryAvailable = !!state.account && c.caps.commentary_available === true;
  let storage = null;
  try { storage = window.localStorage; storage.getItem("probe"); } catch { storage = null; }
  state.lib = createLibrary({ storage, accountId: uid });
  renderCaps(); renderLibrary(); renderPreview(); mountPacketCheck(root);
  root.addEventListener("click", (e) => {
    const t = e.target.closest("[data-template],[data-open],[data-use]");
    if (!t) return;
    // One unsaved report at a time: opening another must not drop it.
    if (state.unsaved) { $("#pr-continue").focus(); return say("Continue or drop your unsaved report first"); }
    $("#pr-scheduled")?.remove();
    if (t.dataset.use) {
      const mine = state.lib.templates().templates.find((x) => x.id === t.dataset.use);
      if (!mine) return;
      startDraft(mine.template_id, null, { ...mine, name: `${mine.name} · ${SAMPLE_INPUT.cutoff.slice(0, 10)}` });
      if (state.changes.length) say(state.changes.join(" "));
    } else if (t.dataset.template) startDraft(t.dataset.template);
    else openDraft(t.dataset.open);
  });
  // After a reload no report is open, whatever the history entry said.
  if (history.state?.report) history.replaceState(null, "");
  // Deep-link hand-off (one read, then cleared).
  let handoff = null;
  try { handoff = JSON.parse(sessionStorage.getItem("defiscoring.pro.handoff") || "null"); sessionStorage.removeItem("defiscoring.pro.handoff"); } catch { handoff = null; }
  let refresh = null;
  try { refresh = readRefresh(sessionStorage, { clear: true }); } catch { /* storage blocked */ }
  const params = new URLSearchParams(location.search);
  const notice = (id, msg) => { const p = document.createElement("p"); p.className = "pr-warn"; p.id = id; p.textContent = msg; root.prepend(p); say(msg); };
  if (params.get("from") && allowed("create")) {
    // Drop ?from= so a reload does not start a second draft.
    try { history.replaceState(null, "", location.pathname); } catch { /* ignore */ }
    const earlier = refresh && state.lib.get(refresh.draft_id);
    if (!validHandoff(handoff)) notice("pr-handoff-missing", "The data from the previous page was not found (it is read once). Open that page again, or start from a template.");
    else if (earlier && canRefresh({ origin: handoff.view, input: handoff.input }) && handoff.input.book_id === refresh.book_id) {
      const name = `${earlier.name.replace(/ · refreshed \d{4}-\d{2}-\d{2}$/, "")} · refreshed ${handoff.input.cutoff.slice(0, 10)}`;
      startDraft(earlier.template_id, handoff, { ...earlier, name, parent_revision: refresh.parent_revision });
      say(["New report started with newer data. The earlier report is unchanged.", ...state.changes].join(" "));
    } else {
      startDraft(params.get("template") || "personal_risk_review", handoff);
      if (refresh) notice("pr-refresh-unlinked", "This is a separate new report. It is not linked to the earlier one, because the wallet is different or the earlier report is gone.");
    }
  } else if (scheduled) await openScheduled(scheduled);
  else if (params.get("draft")) openDraft(params.get("draft"));
}
boot();
