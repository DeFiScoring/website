// assets/js/pro/dossiers-app.js
// ----------------------------------------------------------------------------
// Dossiers screen (#813 protocol evidence, #814 class sections and peers,
// #815 look-through). Every figure comes from the pure contracts in
// dossier.js, asset-sections.js and exposure.js over synthetic samples; this
// file only renders them. Each view can add a dated section to a report:
// attachments.js freezes it and the Reports page reads the hand-off once.
// ----------------------------------------------------------------------------

import { buildDossier, affectedPositions, evidenceSection, AUDIT_NOTE } from "./dossier.js";
import { classSection, comparePeers, CLASS_TEMPLATES } from "./asset-sections.js";
import { lookThroughClaims, availability, applyWaterfall } from "./exposure.js";
import { protocolAttachment, classAttachment, lookthroughAttachment, attachmentHandoff } from "./attachments.js";
import { esc } from "./export.js";
import { newsComparison, itemTimes, outputItems, registerState, removeSource } from "./news-sources.js";
import { incidentState, sideBySide, applyCorrection, newsIncidentAttachment } from "./news-impact.js";
import { SOURCES, ITEMS, NEWS_BOOK, NEWS_CLAIMS, STATEMENT, OBSERVATION, NEWS_AT, NEWS_NOTICE, fixtureLicenceCheck } from "./news-samples.js";
import {
  SAMPLE_NOTICE, INBOX_BOOK, RESEARCH_AT, DOSSIER_INPUT, DOSSIER_BOOKS, DOSSIER_EVENT, CLASS_SUBJECTS, CLASS_PEERS, LOOKTHROUGH,
} from "./screen-samples.js";

const $ = (s, r = document) => r.querySelector(s);
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
$("#pd-notice").textContent = `${SAMPLE_NOTICE} Evidence as of ${RESEARCH_AT}.`;
const label = (s) => String(s).replace(/_/g, " ");
const table = (caption, head, rows) => `<div class="pr-table-wrap"><table class="pr-table"><caption class="pr-muted" style="text-align:left">${esc(caption)}</caption>
  <thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.join("") || `<tr><td colspan="${head.length}">None</td></tr>`}</tbody></table></div>`;
const tr = (cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
const tag = (kind, text) => `<span class="pr-state pr-state--${kind}">${esc(text)}</span>`;

/* ---------------- tabs (WAI-ARIA tabs, arrow keys) ---------------- */
const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(t, focus = true) {
  for (const x of tabs) {
    const on = x === t;
    x.setAttribute("aria-selected", String(on));
    x.tabIndex = on ? 0 : -1;
    document.getElementById(x.getAttribute("aria-controls")).hidden = !on;
  }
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

/** Freeze a section and open it in Reports. A blocked store is explained, never a silent failure. */
function toReport(att, statusId) {
  const h = attachmentHandoff({ source: "dossiers", route: "/dashboard/dossiers/", book_id: INBOX_BOOK.book_id, cutoff: att.as_of, attachments: [att] });
  try { sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(h)); }
  catch {
    const m = "This browser blocked session storage, so the section could not be carried to Reports. Nothing was saved.";
    $(statusId).textContent = m; say(m); return;
  }
  location.href = "/dashboard/reports/?from=dossiers&template=personal_risk_review";
}

/* ---------------- #813 protocol ---------------- */
const protoState = { viewer: "you" };
function renderProtocol() {
  const d = buildDossier(DOSSIER_INPUT, { at: RESEARCH_AT });
  const aff = affectedPositions(DOSSIER_EVENT, DOSSIER_BOOKS, protoState.viewer);
  const paramState = (p) => p.state === "effective" ? tag("good", "In effect") : p.state === "scheduled" ? tag("warn", "Scheduled") : tag("warn", "Proposed — not in effect");
  $("#panel-protocol").innerHTML = `
  <h3 class="pr-h3">${esc(d.protocol)} · ${esc(d.kind)} market family</h3>
  <p class="pr-muted">Current implementation: <code>${esc(d.current_implementation || "unknown")}</code>. Assurance made against an earlier implementation is withheld, not carried forward.</p>
  ${table("Deployment intervals", ["Implementation", "From", "To", "Status"], d.deployments.map((x) => tr([`<code>${esc(x.implementation)}</code>`, esc(x.effective_from), esc(x.effective_to || "—"), x.effective_to ? tag("unknown", "Superseded") : tag("good", "Current")])))}
  ${table("Assessments", ["Assessment", "Implementation", "Date", "Status"], d.assessments.map((a) => tr([esc(a.id), `<code>${esc(a.implementation)}</code>`, esc(a.date), a.status === "withheld" ? `${tag("unknown", "Withheld")} ${esc(label(a.reason))}` : tag("good", "Current")])))}
  ${table("Parameters", ["Parameter", "Value", "Date", "State"], d.parameters.map((p) => tr([esc(p.name), esc(p.value), esc(p.effective_at || p.proposed_at || "—"), paramState(p)])))}
  ${table("Size and liquidity — separate figures, not interchangeable", ["Figure", "Value (USD)"], [["TVL", d.liquidity.tvl], ["Available withdrawals", d.liquidity.available_withdrawals], ["Credit limits", d.liquidity.credit_limits], ["Debt outstanding", d.liquidity.debt_outstanding]].map(([k, v]) => tr([esc(k), v == null ? tag("unknown", "Unknown") : esc(v)])))}
  <p class="pr-muted">${esc(d.liquidity.note)}</p>
  ${d.conflicts.length ? `<p class="pr-warn" id="pd-conflict">Sources disagree: ${d.conflicts.map((c) => `${esc(label(c.field))} ${c.values.map(esc).join(" vs ")}`).join("; ")}. No single value is chosen.</p>` : ""}
  ${table("Audits", ["Reference", "Date", "Covers the current version?"], d.audits.map((a) => tr([esc(a.ref), esc(a.date), a.covers_current ? tag("good", "Yes") : tag("unknown", "No — earlier implementation")])))}
  <p class="pr-muted">${esc(AUDIT_NOTE)}</p>
  ${table("Risk dimensions for this market family", ["Dimension", "Applicability"], d.dimensions.map((x) => tr([esc(label(x.id)), x.applicability === "unknown" ? tag("unknown", "Unknown") : esc(x.applicability)])))}
  <p class="pr-muted">Admin and ownership concentration: ${tag("unknown", label(d.ownership_concentration.state))} (${esc(label(d.ownership_concentration.reason || ""))}).</p>
  <h4 class="pr-h3">Control timeline</h4>
  <ol class="pr-list" id="pd-timeline">${d.control_timeline.map((e) => `<li>${esc(e.at)} — ${esc(label(e.kind))}: ${esc(e.detail)}</li>`).join("")}</ol>
  <fieldset class="pr-card"><legend class="pr-h3">Affected books for the ${esc(label(DOSSIER_EVENT.kind))} on ${esc(DOSSIER_EVENT.market)}</legend>
    <label class="pr-label" for="pd-viewer">View as</label>
    <select id="pd-viewer" class="pr-input" style="max-width:320px">
      <option value="you"${protoState.viewer === "you" ? " selected" : ""}>You (member of the sample book)</option>
      <option value="nobody"${protoState.viewer === "nobody" ? " selected" : ""}>A viewer with no book access</option>
    </select>
    <div id="pd-affected" role="status">${aff.affected.length
      ? `<p>${aff.affected.length} position(s) in a book you can open: ${aff.affected.map((a) => `<a href="/dashboard/inbox/">book ${esc(a.book_id)}, position ${esc(a.position_id)}</a>`).join(", ")}.</p>`
      : "<p>No book you can open is affected. Other books are not disclosed.</p>"}</div>
  </fieldset>
  <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pd-proto-report">Add dated evidence section to report</button></div>
  <p class="pr-muted" id="pd-proto-status"></p>`;
  $("#pd-viewer").onchange = (e) => { protoState.viewer = e.target.value; renderProtocol(); $("#pd-viewer").focus(); say($("#pd-affected").textContent.trim()); };
  $("#pd-proto-report").onclick = () => toReport(protocolAttachment(evidenceSection(d, { cutoff: RESEARCH_AT }), { book_id: INBOX_BOOK.book_id }), "#pd-proto-status");
}

/* ---------------- #814 class sections ---------------- */
const classState = { cls: "stablecoin" };
const kindText = { measured: "Measured", issuer_claim: "Issuer claim", legal_review: "Legal review" };
function renderClass() {
  const s = classSection(CLASS_SUBJECTS[classState.cls], { cutoff: RESEARCH_AT });
  const peers = classState.cls === "stablecoin" ? comparePeers(CLASS_PEERS, { cutoff: RESEARCH_AT }) : null;
  $("#panel-class").innerHTML = `
  <label class="pr-label" for="pd-class">Asset class</label>
  <select id="pd-class" class="pr-input" style="max-width:340px">${Object.entries(CLASS_TEMPLATES).map(([k, t]) => `<option value="${esc(k)}"${k === classState.cls ? " selected" : ""}>${esc(t.label)}</option>`).join("")}</select>
  <h3 class="pr-h3" id="pd-class-h">${esc(s.label)}: subject ${esc(s.subject)}</h3>
  <p class="pr-muted">Model ${esc(s.model)}, cutoff ${esc(s.cutoff)}. Measurements, issuer claims and legal review are labelled separately and never combined.</p>
  ${table("Fields for this class", ["Field", "Value", "Kind", "As of", "Evidence", "Why withheld"], s.fields.map((f) => f.status === "shown"
    ? tr([esc(label(f.field)), esc(f.value), esc(kindText[f.kind] || f.kind), esc(f.at), `<code>${esc(f.evidence_id)}</code>`, ""])
    : tr([esc(label(f.field)), tag("unknown", "Withheld"), "", esc(f.at || "—"), f.evidence_id ? `<code>${esc(f.evidence_id)}</code>` : "", esc(f.text)])))}
  ${peers ? `<h4 class="pr-h3">Peer comparison</h4>
  <p class="pr-muted">Ranked only with subjects of the same class and method version, listed at the cutoff. No aggregate is produced.</p>
  ${table("Ranked peers", ["Rank", "Subject", "Note"], peers.ranked.map((r) => tr([String(r.rank), esc(r.id), r.delisted ? `Delisted ${esc(r.delisted)} — history kept` : ""])))}
  ${table("Not ranked", ["Subject", "Reason"], peers.unranked.map((u) => tr([esc(u.id), `${esc(label(u.reason))}${u.detail ? ` (${esc(u.detail)})` : ""}`])))}` : `<p class="pr-muted">Peer comparison is shown for the stablecoin sample only.</p>`}
  <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pd-class-report">Add class section to report</button></div>
  <p class="pr-muted" id="pd-class-status"></p>`;
  $("#pd-class").onchange = (e) => { classState.cls = e.target.value; renderClass(); $("#pd-class").focus(); say($("#pd-class-h").textContent); };
  $("#pd-class-report").onclick = () => toReport(classAttachment(s, { book_id: INBOX_BOOK.book_id, peers }), "#pd-class-status");
}

/* ---------------- #815 look-through ---------------- */
const ltState = { fixture: "shared" };
const FIXTURE_LABELS = { shared: "Two strategies sharing a wrapper, with a cycle", claims: "Pending withdrawal, LP fees and restricted margin" };
function renderExposure() {
  const f = LOOKTHROUGH[ltState.fixture];
  const lt = lookThroughClaims(f.holdings, f.wrappers, LOOKTHROUGH.assets);
  const av = ltState.fixture === "claims" ? availability(lt.rows) : null;
  const wf = ltState.fixture === "shared" ? applyWaterfall(LOOKTHROUGH.tranches, LOOKTHROUGH.loss) : null;
  $("#panel-exposure").innerHTML = `
  <label class="pr-label" for="pd-fixture">Sample position</label>
  <select id="pd-fixture" class="pr-input" style="max-width:380px">${Object.entries(FIXTURE_LABELS).map(([k, l]) => `<option value="${k}"${k === ltState.fixture ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
  <p id="pd-nav" role="status" class="${lt.conclusion === "complete" ? "pr-ok" : "pr-warn"}">Net asset value: ${esc(lt.nav_label)} USD. ${lt.conclusion === "complete" ? "Every leg resolved." : "Conclusion withheld until the unresolved legs are read."}</p>
  ${table("Claims by asset and kind (each counted once)", ["Asset", "Kind", "Units", "Value (USD)", "Paths"], lt.by_asset.map((a) => tr([esc(a.asset), esc(label(a.kind)), esc(a.units), esc(a.value), String(a.paths)])))}
  ${table("Every path, holding to claim", ["Holding", "Path", "Kind", "Units", "Value (USD)"], lt.rows.map((r) => tr([esc(r.holding), esc(r.path.join(" → ")), esc(label(r.kind)), esc(r.units), esc(r.value)])))}
  ${table("Unresolved — excluded from the value", ["Holding", "Path", "Reason"], lt.unresolved.map((u) => tr([esc(u.holding), esc(u.path.join(" → ")), tag("unknown", label(u.reason))])))}
  ${lt.shared_capacity.length ? table("Shared exit capacity", ["Wrapper", "Per day", "Shared by"], lt.shared_capacity.map((c) => tr([esc(c.wrapper), `${esc(c.exit_per_day)} ${esc(c.asset)}`, esc(c.shared_by.join(", "))]))) + `<p class="pr-muted">${esc(lt.shared_capacity[0].note)}</p>` : ""}
  ${av ? table("Availability", ["Bucket", "Value (USD)"], [["Available now", av.available_now], ["Pending (not cash now)", av.pending], ["Receivable (not cash now)", av.receivable], ["Restricted (not cash now)", av.restricted]].map(([k, v]) => tr([esc(k), esc(v)]))) + `<p class="pr-muted">${esc(av.note)}</p>` : ""}
  ${wf ? table(`Loss of ${LOOKTHROUGH.loss} USD allocated junior first`, ["Tranche", "Principal", "Loss", "Remaining", "State"], wf.tranches.map((t) => tr([esc(t.id), esc(t.principal), esc(t.loss), esc(t.remaining_principal), t.exhausted ? tag("bad", "Exhausted") : tag("good", "Not exhausted")]))) : ""}
  <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pd-lt-report">Add look-through to report</button></div>
  <p class="pr-muted" id="pd-lt-status"></p>`;
  $("#pd-fixture").onchange = (e) => { ltState.fixture = e.target.value; renderExposure(); $("#pd-fixture").focus(); say($("#pd-nav").textContent); };
  $("#pd-lt-report").onclick = () => toReport(lookthroughAttachment(lt, { book_id: INBOX_BOOK.book_id, at: RESEARCH_AT, availability: av, waterfall: wf }), "#pd-lt-status");
}

/* ---------------- #853–#855 news impact ---------------- */
const NEWS_FIXTURES = { incidents: "Reviewed sources admitted", onchain: "On-chain evidence only (no external source admitted)", removed: "Issuer source removed", none: "No admitted news" };
const newsState = { fixture: "incidents" };

function newsIncidentView(items) {
  const ids = new Set(items.map((item) => item.item_id));
  const claims = NEWS_CLAIMS.filter((claim) => claim.sources.length && claim.sources.every((id) => ids.has(id)));
  const statement = ids.has("it_issuer") ? STATEMENT : null;
  const observation = ids.has("it_market_observation") ? OBSERVATION : null;
  return {
    view: incidentState({ claims, book: NEWS_BOOK, at: NEWS_AT }),
    comparison: statement || observation ? sideBySide(statement, observation) : null,
  };
}

function renderNews() {
  const ctx = { audience: "owner", territory: "EU", at: NEWS_AT, licenceCheck: fixtureLicenceCheck };
  const items = newsState.fixture === "none" ? [] : ITEMS;
  const sources = newsState.fixture === "onchain" ? SOURCES.filter((s) => s.kind === "onchain_event") : SOURCES;
  const initial = registerState(sources);
  const register = newsState.fixture === "removed" ? removeSource(initial, "src_issuer", NEWS_AT, items).state : initial;
  const cmp = newsComparison(register.sources, items, ctx);
  const { view, comparison: sbs } = newsIncidentView([...cmp.evidence, ...cmp.external]);
  const corr = view.incidents.some((incident) => incident.claim_id === "cl_issuer_change") ? applyCorrection([
    { id: "Draft report (this book)", type: "draft", claim_ids: ["cl_issuer_change"] },
    { id: "Approved version 3", type: "approved_version", claim_ids: ["cl_issuer_change"] },
    { id: "Assistant summary built on licensed text", type: "assistant_result", claim_ids: ["cl_issuer_change"], uses_restricted: true },
  ], { correction_id: "corr_1", claim_id: "cl_issuer_change", at: "2026-12-10T09:00:00Z" }) : null;
  const impactRows = (rows, eff) => rows.map((r) => tr([esc(r.label), esc(r.paths.join("; ")), `${esc(r.value_before)} → ${esc(r.value_after)}`, r.hf_before ? `${esc(r.hf_before)} → ${esc(r.hf_after)}` : "—", eff ? tag("warn", "Applied") : tag("unknown", "Not applied")]));
  $("#panel-news").innerHTML = `
  <p class="pr-muted">${esc(NEWS_NOTICE)} As of ${esc(NEWS_AT)}.</p>
  <label class="pr-label" for="pd-news-fixture">Sample</label>
  <select id="pd-news-fixture" class="pr-input" style="max-width:420px">${Object.entries(NEWS_FIXTURES).map(([k, l]) => `<option value="${k}"${k === newsState.fixture ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
  <p id="pd-news-cmp" role="status" class="${cmp.state === "available" ? "pr-ok" : "pr-warn"}">${cmp.state === "available" ? `News comparison available from ${cmp.external.length} admitted external item(s). ${cmp.hidden_items} item(s) hidden.` : `News comparison unavailable. ${esc(cmp.reason)}${cmp.evidence.length ? " Admitted evidence is still shown." : ""}`}</p>
  ${table("Evidence shown in this view", ["Item", "Occurred", "Published", "First observed", "Effective", "Corrected", "Knowledge cutoff"], [...cmp.evidence, ...cmp.external].map((item) => {
    const t = itemTimes(item);
    const title = item.attribution ? `${item.title} · ${item.attribution}` : item.title;
    return tr([esc(title), ...Object.values(t).map((at) => esc(at))]);
  }))}
  ${view.state === "no_news" ? `<p class="pr-ok" id="pd-news-state">${esc(view.message)}</p>` : view.incidents.map((i) => `
    <h4 class="pr-h3">${esc(i.subject)}: ${esc(label(i.kind))} <span class="pr-muted">(${esc(i.status)}, observed ${esc(i.observed_at)})</span></h4>
    <p class="${i.impact.applied ? "pr-warn" : "pr-muted"}">${esc(i.impact.reason)} Independent observations: ${i.independent_evidence}.${i.dissent.length ? ` Dissent: ${esc(i.dissent.join("; "))}.` : ""}</p>
    ${i.challenge ? `<p class="pr-muted">${esc(i.challenge)}</p>` : ""}
    ${table(i.impact.applied ? "Effective impact" : "Proposed impact — shown, not applied", ["Holding", "Paths", "Value (USD)", "Protocol HF", "State"], impactRows(i.impact.applied ? i.impact.effective_impacts : i.impact.proposed_impacts, i.impact.applied))}
    <p class="pr-muted">Exposure through all paths: ${esc(i.impact.exposure_value)} USD, each holding counted once.</p>`).join("")}
  ${sbs ? table("Issuer statement and independent observation", ["Source", "Figure", "Window", "Status"], sbs.rows.map((r) => tr([esc(r.who), esc(r.value ?? "—"), esc(r.window || "—"), tag(r.state === "confirmed" ? "good" : "unknown", r.label)]))) + sbs.notes.map((n) => `<p class="pr-muted">${esc(n)}</p>`).join("") : ""}
  ${corr ? table(`Correction ${corr.record.correction_id}, ${corr.record.at}`, ["Record", "What happened"], corr.records.map((r) => tr([esc(r.id), esc(r.needs_review ? "Flagged for review" : r.replay === "revoked" ? `Replay revoked: ${r.revoked_reason}` : r.correction_links ? r.correction_links[0].note : "Linked")]))) : ""}
  <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pd-news-report">Add news evidence to report</button></div>
  <p class="pr-muted">Reports include evidence permitted for redistribution.</p>
  <p class="pr-muted" id="pd-news-status"></p>`;
  $("#pd-news-fixture").onchange = (e) => { newsState.fixture = e.target.value; renderNews(); $("#pd-news-fixture").focus(); say($("#pd-news-cmp").textContent); };
  $("#pd-news-report").onclick = () => {
    const admitted = outputItems(register, items, "export", { ...ctx, audience: "recipient" });
    const report = incidentState({ book: NEWS_BOOK, at: NEWS_AT });
    toReport(newsIncidentAttachment(report, { book_id: INBOX_BOOK.book_id, at: NEWS_AT, evidence: admitted.items }), "#pd-news-status");
  };
}

renderProtocol(); renderClass(); renderExposure(); renderNews();
const start = tabs.find((t) => t.id === "tab-" + location.hash.slice(1));
if (start) selectTab(start, false);
