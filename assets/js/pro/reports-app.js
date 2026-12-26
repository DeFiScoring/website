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

import { buildRevision } from "./revision.js";
import { createLibrary, draftFromView, TEMPLATES } from "./library.js";
import { defaultLayout, moveSection, setNotes, setSettings, previewModel, normalizeLayout, SECTION_LABELS } from "./composer.js";
import { toJSON, toCSV, toPrintHTML, filenameFor, deliver, esc } from "./export.js";
import { resolveCapabilities, DENIAL_REASONS } from "./capabilities.js";
import { SAMPLE_INPUT, SAMPLE_LABEL } from "./sample.js";
import { outputItems } from "./news-sources.js";
import { reviewNewsReportSection } from "./news-impact.js";
import { createClient } from "./client-work.js";
import { beforeClose, buildScheduled, figuresFor, PERSONAL, templateOf, withScenarios } from "./scheduled-draft.js";
import { SOURCES, ITEMS, fixtureLicenceCheck } from "./news-samples.js";

const $ = (sel, root = document) => root.querySelector(sel);
const root = $("#pro-reports");
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };

const state = { caps: null, account: null, lib: null, draft: null, revision: null, layout: null, model: null, mode: "current", audience: "owner", currency: "USD", authorized: new Set(),
  opened: "", unsaved: null, accepted: null, includeCommentary: false, commentaryAvailable: false };
let frameReady;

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
const preservedLocal = () => state.revision && state.authorized.has(state.revision.digest);
// A saved draft that was previewed or exported here keeps its local authorization after a reload,
// but only for the identical revision: the rebuilt digest must equal the saved one.
const savedAuthorized = () => !!(state.revision && state.draft?.revision_digest && ["previewed", "exported"].includes(state.draft.status) && state.revision.digest === state.draft.revision_digest);

function renderCaps() {
  const el = $("#pro-caps");
  const rows = [
    ["Create, save and reopen drafts", "create"], ["Preview", "render_preview"], ["Personal PDF", "export_pdf"],
    ["Personal CSV", "export_csv"], ["Personal JSON", "export_json"], ["Sync across devices", "sync"],
    ["Client review", "client_review"], ["Signed issued copies", "sign"], ["Archive", "archive"], ["Share", "share"],
  ];
  el.innerHTML = `<h2 class="pr-h">What this account can do</h2>
  ${state.unknownPlan ? `<p class="pr-warn" role="status">Your plan could not be confirmed. New reports are paused; drafts already previewed on this device stay available.</p>` : ""}
  <table class="pr-table"><caption class="sr-only">Report capabilities</caption><thead><tr><th scope="col">Action</th><th scope="col">Status</th></tr></thead><tbody>
  ${rows.map(([label, a]) => `<tr><th scope="row">${label}</th><td>${allowed(a) ? "✓ Included" : `✕ ${esc(DENIAL_REASONS[state.caps.denied[a]] || "Not available")}`}</td></tr>`).join("")}
  </tbody></table>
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
  <label class="pr-label" for="pr-search">Search by name, period, scope or revision</label>
  <input id="pr-search" class="pr-input" type="search" value="${esc(q)}" autocomplete="off">
  ${state.unsaved ? `<div class="pr-warn" id="pr-unsaved"><p>“${esc(state.unsaved.draft.name)}” has changes that are not saved.</p>
    <button type="button" class="pr-btn" id="pr-continue">Continue</button><button type="button" class="pr-btn" id="pr-drop">Drop changes</button></div>` : ""}
  ${!res.ok ? `<p class="pr-warn" role="alert">Local storage is unavailable (${esc(res.reason)}). You can still preview and export; drafts will not be saved.</p>` :
    res.drafts.length === 0 ? `<p class="pr-empty">No saved reports yet. Pick a template above; the sample book is simulated data.</p>` :
    `<ul class="pr-list" aria-label="Saved reports">${res.drafts.map((d) => `<li><button type="button" class="pr-link" data-open="${esc(d.id)}">${esc(d.name)}</button>
      <span class="pr-badge pr-badge--${esc(d.status)}">${esc(d.status)}</span> <span class="pr-muted">${esc((d.scope?.cutoff || "").slice(0, 10))}${d.revision_digest ? " · " + esc(d.revision_digest.slice(7, 15)) : ""}</span></li>`).join("")}</ul>`}`;
  if (state.unsaved) {
    $("#pr-continue").onclick = () => { restoreUnsaved(); enter(); };
    $("#pr-drop").onclick = () => { state.unsaved = null; renderLibrary(); $("#pr-lib-h").focus(); say("Changes dropped"); };
  }
  $("#pr-search").addEventListener("input", () => { renderLibrary(); $("#pr-search").focus(); });
}

/* ---------------- composer + preview ---------------- */

function freeze() {
  const input = state.draft.input || SAMPLE_INPUT;
  const r = buildRevision({ ...JSON.parse(JSON.stringify(input)), sections: state.layout.sections, scenarios: state.draft.scenarios?.length ? state.draft.scenarios : input.scenarios, mode: state.mode, parent_revision: state.draft.parent_revision || input.parent_revision || null });
  if (!r.ok) {
    state.revision = null;
    state.model = null;
    renderPreview();
    const why = `This report cannot be built: ${r.error.replace(/_/g, " ")}${r.field ? ` (${r.field})` : ""}. Nothing was changed.`;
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
  el.innerHTML = `<h2 class="pr-h" id="pr-comp-h" tabindex="-1">${esc(state.draft.name)}</h2>
  <p class="pr-muted">${state.draft.input ? "" : esc(SAMPLE_LABEL) + " · "}Cutoff ${esc((state.draft.input || SAMPLE_INPUT).cutoff)}${state.draft.scope?.excluded?.length ? ` · ${state.draft.scope.excluded.length} excluded row(s) carried from the view` : ""}</p>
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
   <label class="pr-label" for="pr-ccy">Currency</label><select id="pr-ccy" class="pr-input">${["USD", "EUR", "GBP"].map((c) => `<option ${state.currency === c ? "selected" : ""}>${c}</option>`).join("")}</select>
   <label class="pr-check"><input type="checkbox" id="pr-notes" ${L.notes_enabled ? "checked" : ""}> Include notes (commentary, kept apart from computed figures)</label>
   <label class="pr-check"><input type="checkbox" id="pr-recipient" ${state.audience === "recipient" ? "checked" : ""}> Preview as recipient (owner-only notes and restricted values removed)</label>
  </fieldset>
  <h3 class="pr-h3" id="pr-sec-h">Section order</h3>
  <p class="pr-muted" id="pr-sec-help">Use the buttons, or Alt+↑ / Alt+↓ on a section, to reorder. Figures do not change.</p>
  <ol class="pr-sections" aria-labelledby="pr-sec-h" aria-describedby="pr-sec-help">${L.sections.map((s, i) => `<li tabindex="0" data-sec="${s}"><span>${esc(SECTION_LABELS[s])}</span>
   <span><button type="button" class="pr-mini" data-move="${s}" data-d="-1" aria-label="Move ${esc(SECTION_LABELS[s])} up" ${i === 0 ? "disabled" : ""}>↑</button>
   <button type="button" class="pr-mini" data-move="${s}" data-d="1" aria-label="Move ${esc(SECTION_LABELS[s])} down" ${i === L.sections.length - 1 ? "disabled" : ""}>↓</button></span></li>`).join("")}</ol>`;
  bindComposer();
}

function bindComposer() {
  $("#pr-preview-btn").onclick = () => { doPreview(); $("#pro-preview").focus(); };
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
  const upd = (patch) => { state.layout = setSettings(state.layout, patch); };
  $("#pr-title").onchange = (e) => upd({ title: e.target.value });
  $("#pr-period").onchange = (e) => upd({ period: e.target.value });
  $("#pr-unit").onchange = (e) => { upd({ unit: e.target.value }); doPreview(); };
  $("#pr-paper").onchange = (e) => upd({ paper: e.target.value });
  $("#pr-ccy").onchange = (e) => { state.currency = e.target.value; doPreview(); };
  $("#pr-notes").onchange = (e) => { state.layout = setNotes(state.layout, e.target.checked); doPreview(); };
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
  if (!allowed("render_preview") && !preservedLocal()) {
    if (!freeze()) return;
    if (!savedAuthorized()) { state.revision = null; return deny(); }
  } else if (!freeze()) return;
  projectPreview(announce);
}

function projectPreview(announce) {
  const template = TEMPLATES.find((t) => t.id === state.draft.template_id);
  const output_mode = state.draft.output_mode === "exceptions_only" ? "exceptions_only" : template?.output_mode;
  const m = previewModel(state.revision, state.layout, { output_mode, audience: state.audience, mode: state.mode, currency: state.currency, restricted_fields: state.audience === "recipient" ? ["quantity"] : [],
    commentary: state.accepted, include_commentary: state.includeCommentary,
    ...(state.resumed ? { freshnessAt: new Date().toISOString() } : {}) });
  state.model = withCurrentNewsRights(m);
  if (m.status === "ready" || m.status === "withheld") state.authorized.add(state.revision.digest);
  renderPreview();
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

function renderPreview() {
  const el = $("#pro-preview");
  const m = state.model;
  renderWalletSummary();
  if (!m) { el.innerHTML = `<p class="pr-muted">Open or start a report to see its preview here.</p>`; return; }
  if (m.status === "choose_historical_or_refresh") {
    el.innerHTML = `<h2 class="pr-h">Preview</h2><p class="pr-warn" role="alert">${esc(m.message)}</p>
    <button type="button" class="pr-btn" id="pr-hist">Preview as dated historical report</button>`;
    $("#pr-hist").onclick = () => { state.mode = "historical"; doPreview(); };
    return;
  }
  if (m.status === "fx_unknown") { el.innerHTML = `<h2 class="pr-h">Preview</h2><p class="pr-warn" role="alert">${esc(m.message)}</p>`; return; }
  const canExport = (f) => allowed(`export_${f}`) || preservedLocal();
  el.innerHTML = `<h2 class="pr-h">Preview</h2>
  <p class="pr-mode pr-mode--${esc(m.output_mode)}"><strong>${esc(m.output_label)}</strong></p>
  <p class="pr-muted">Coverage ${esc(m.coverage.label)} · Cutoff ${esc(m.cutoff)} · ${esc(m.currency)} · Revision <code>${esc(m.revision_id)}</code></p>
  ${m.parent_revision ? `<p class="pr-muted">Previous revision <code>${esc(m.parent_revision)}</code></p>` : ""}
  ${m.freshness ? `<p class="${m.freshness.status === "stale" ? "pr-warn" : "pr-muted"}" id="pr-freshness" role="status" data-freshness="${esc(m.freshness.status)}">${esc(m.freshness.message)}</p>` : ""}
  <div class="pr-actions" role="group" aria-label="Export">
   ${["pdf", "csv", "json"].map((f) => `<button type="button" class="pr-btn" data-export="${f}" ${canExport(f) ? "" : "disabled"}>${f.toUpperCase()}</button>`).join("")}
  </div><div id="pr-export-status" role="status" class="pr-muted"></div>
  <iframe id="pr-doc" title="Report preview, ${esc(m.output_label)}" class="pr-doc" sandbox="allow-modals allow-same-origin"></iframe>`;
  const frame = $("#pr-doc");
  frameReady = new Promise((ready) => frame.addEventListener("load", ready, { once: true }));
  frame.srcdoc = toPrintHTML(m);
  root.querySelectorAll("[data-export]").forEach((b) => (b.onclick = () => doExport(b.dataset.export)));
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
    ${prior ? `<label class="pr-check"><input type="checkbox" id="pr-prior-ai"${state.includeCommentary ? " checked" : ""}> Include prior AI commentary</label>` : ""}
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
    say(checked ? (state.model?.commentary ? "Prior authorized commentary included." : "Prior commentary is unavailable.") : "Prior commentary removed. Portfolio figures stay the same.");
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

function browserDownload(name, mime, text) {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(new Blob([text], { type: mime }));
      const a = Object.assign(document.createElement("a"), { href: url, download: name, rel: "noopener" });
      if (!("download" in a)) { URL.revokeObjectURL(url); resolve("blocked"); return; }
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      // A browser click requests a download; it cannot confirm a saved file.
      resolve("requested");
    } catch { resolve("blocked"); }
  });
}

async function doExport(fmt) {
  let commentaryNotice = "";
  if (state.model?.commentary) {
    if (!await refreshCommentary(state.model)) return;
    projectPreview(false);
    if (!state.model.commentary) commentaryNotice = " Prior commentary authorization could not be confirmed, so it was omitted.";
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
  const text = fmt === "csv" ? toCSV(m) : toJSON(m);
  const r = await deliver({ download: browserDownload }, { name: filenameFor(m, fmt), mime: fmt === "csv" ? "text/csv;charset=utf-8" : "application/json", text });
  if (r.delivered) {
    st.textContent = `Downloaded ${filenameFor(m, fmt)}.` + commentaryNotice;
    if (state.draft.id && state.lib) { state.draft = { ...state.draft, status: "exported", revision_digest: m.revision_digest }; state.lib.save(state.draft); }
  } else if (r.outcome === "requested") {
    st.textContent = `Download requested for ${filenameFor(m, fmt)}. Check your browser downloads to confirm it was saved. Your draft is unchanged; retry or use the on-screen preview if needed.` + commentaryNotice;
  } else {
    st.textContent = "The download did not start. Your draft is unchanged. Retry, or read the on-screen preview.";
  }
}

/* ---------------- drafts ---------------- */

// What the person can change in the composer. A report differs from what was opened or last saved when this does.
const signature = () => JSON.stringify([state.draft.name, state.layout]);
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
  if (state.unsaved || (isUnsaved() && (isUnsaved.edits() || !state.handed))) e.preventDefault();
});

function saveDraft() {
  const out = $("#pr-save-status");
  state.draft = { ...state.draft, layout: state.layout, revision_digest: state.revision?.digest || state.draft.revision_digest, status: state.model ? "previewed" : state.draft.status };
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

function startDraft(template, handoff) {
  const view = handoff?.view || { source: "sample", cutoff: SAMPLE_INPUT.cutoff, selected: SAMPLE_INPUT.positions.map((p) => ({ id: p.id, kind: "position", label: `${p.asset} (${p.kind})` })), excluded: [] };
  const d = draftFromView(view, { template });
  d.input = handoff?.input || null;
  state.draft = d; state.layout = defaultLayout(d.layout.sections); state.layout = setNotes(state.layout, d.layout.notes_enabled);
  state.layout.sections = withScenarios(state.layout.sections, d.input);
  state.includeCommentary = false;
  state.model = null; state.revision = null; state.mode = "current"; state.resumed = false;
  state.unsaved = null; state.opened = signature(); state.handed = !!handoff; if (!handoff) enter();
  renderComposer();
  if (d.input?.wallet_scope) doPreview(false);
  else renderPreview();
  $("#pr-comp-h")?.focus();
}
function openDraft(id, unsaved) {
  const d = unsaved || state.lib.get(id);
  if (!d) return say("That draft is no longer available");
  state.draft = d; state.layout = normalizeLayout(d.layout || {});
  state.includeCommentary = false;
  state.model = null; state.revision = null; state.resumed = true;
  state.unsaved = null; state.opened = signature(); state.handed = false; enter();
  renderComposer(); doPreview(false);
  $("#pr-comp-h")?.focus();
}
function closeDraft() {
  if (isUnsaved()) state.unsaved = { draft: state.draft, layout: state.layout, mode: state.mode, audience: state.audience, currency: state.currency, resumed: state.resumed, opened: state.opened };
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
    return;
  }
  const uid = (await accountId()) || "this-device";
  state.account = c.accountId || null;
  state.commentaryAvailable = !!state.account && c.caps.commentary_available === true;
  let storage = null;
  try { storage = window.localStorage; storage.getItem("probe"); } catch { storage = null; }
  state.lib = createLibrary({ storage, accountId: uid });
  renderCaps(); renderLibrary(); renderPreview();
  root.addEventListener("click", (e) => {
    const t = e.target.closest("[data-template],[data-open]");
    if (!t) return;
    // One unsaved report at a time: opening another must not drop it.
    if (state.unsaved) { $("#pr-continue").focus(); return say("Continue or drop your unsaved report first"); }
    $("#pr-scheduled")?.remove();
    if (t.dataset.template) startDraft(t.dataset.template);
    else openDraft(t.dataset.open);
  });
  // After a reload no report is open, whatever the history entry said.
  if (history.state?.report) history.replaceState(null, "");
  // Deep-link hand-off (one read, then cleared).
  let handoff = null;
  try { handoff = JSON.parse(sessionStorage.getItem("defiscoring.pro.handoff") || "null"); sessionStorage.removeItem("defiscoring.pro.handoff"); } catch { handoff = null; }
  const params = new URLSearchParams(location.search);
  if (params.get("from") && allowed("create")) {
    // Drop ?from= so a reload does not start a second draft.
    try { history.replaceState(null, "", location.pathname); } catch { /* ignore */ }
    if (validHandoff(handoff)) startDraft(params.get("template") || "personal_risk_review", handoff);
    else {
      const msg = "The data from the previous page was not found (it is read once). Open that page again, or start from a template.";
      const p = document.createElement("p"); p.className = "pr-warn"; p.id = "pr-handoff-missing"; p.textContent = msg;
      root.prepend(p);
      say(msg);
    }
  } else if (scheduled) await openScheduled(scheduled);
  else if (params.get("draft")) openDraft(params.get("draft"));
}
boot();
