// assets/js/pro/dossiers-app.js
// ----------------------------------------------------------------------------
// Dossiers screen (#813 protocol evidence, #814 class sections and peers,
// #815 look-through). Every figure comes from the pure contracts in
// dossier.js, asset-sections.js and exposure.js over synthetic samples; this
// file only renders them. Each view can add a dated section to a report:
// attachments.js freezes it and the Reports page reads the hand-off once.
// ----------------------------------------------------------------------------

import { buildDossier, affectedPositions, controlText, openBook, evidenceSection, AUDIT_NOTE } from "./dossier.js";
import { classSection, comparePeers, CLASS_TEMPLATES } from "./asset-sections.js";
import { lookThroughClaims, availability, applyWaterfall } from "./exposure.js";
import { protocolAttachment, classAttachment, lookthroughAttachment, attachmentHandoff } from "./attachments.js";
import { esc } from "./export.js";
import { codeText, dateText } from "./readable.js";
import { decideUse, newsComparison, itemTimes, outputItems, registerState, removeSource } from "./news-sources.js";
import { incidentState, sideBySide, applyCorrection, onArticleChanged, newsIncidentAttachment } from "./news-impact.js";
import { governanceStage } from "./claim-groups.js";
import { SOURCES, ITEMS, NEWS_BOOK, NEWS_CLAIMS, NEWS_LINEAGE, NEWS_CORRECTION, NEWS_HISTORY, STATEMENT, OBSERVATION, GOVERNANCE, fixtureLicenceCheck } from "./news-samples.js";
import {
  SAMPLE_NOTICE, INBOX_BOOK, RESEARCH_AT, DOSSIERS, DOSSIER_BOOKS, CLASS_SUBJECTS, CLASS_PEERS, LOOKTHROUGH,
} from "./screen-samples.js";

const $ = (s, r = document) => r.querySelector(s);
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
$("#pd-notice").textContent = `${SAMPLE_NOTICE} Evidence as of ${RESEARCH_AT}.`;
const label = (s) => String(s).replace(/_/g, " ");
// Table roles are written out because the phone layout (.pr-stack) changes `display`, which can drop them.
const table = (caption, head, rows) => `<div class="pr-table-wrap"><table class="pr-table pr-stack" role="table"><caption class="pr-muted" style="text-align:left">${esc(caption)}</caption>
  <thead role="rowgroup"><tr role="row">${head.map((h) => `<th scope="col" role="columnheader">${esc(h)}</th>`).join("")}</tr></thead><tbody role="rowgroup">${rows.map((cells) => `<tr role="row">${
    cells.map((c, i) => `<td role="cell" data-label="${esc(head[i])}">${c}</td>`).join("")}</tr>`).join("") || `<tr role="row"><td role="cell" colspan="${head.length}">None</td></tr>`}</tbody></table></div>`;
const tr = (cells) => cells; // one row of table(): cells are markup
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
const FAMILIES = { lending: "Lending", dex: "Exchange pool", staking: "Staking", vault: "Vault" };
const protoState = { viewer: "you", family: "lending", event: null };
/** One protocol for both tabs, so that they never speak of different ones. */
const familySelect = (id) => `<label class="pr-label" for="${id}">Sample protocol</label>
  <select id="${id}" class="pr-input" style="max-width:340px">${Object.entries(FAMILIES).map(([k, t]) => `<option value="${k}"${k === protoState.family ? " selected" : ""}>${t}: ${esc(DOSSIERS[k].protocol)}</option>`).join("")}</select>`;
function onFamily(id, heading) {
  $("#" + id).onchange = (e) => { protoState.family = e.target.value; protoState.event = null; renderProtocol(); renderContracts(); $("#" + id).focus(); say($(heading).textContent); };
}
const whole = (e) => e.market ?? "the whole protocol";
function renderProtocol() {
  const d = buildDossier(DOSSIERS[protoState.family], { at: RESEARCH_AT });
  // The event in question: the chosen one, else the latest proposal, else the latest entry.
  const proposal = d.control_timeline.findLastIndex((e) => e.kind === "parameter_proposed");
  const chosen = protoState.event ?? (proposal >= 0 ? proposal : d.control_timeline.length - 1), event = d.control_timeline[chosen];
  const aff = affectedPositions(event, DOSSIER_BOOKS, protoState.viewer);
  const evidenceText = (x) => `${x.value == null ? `${tag("warn", "Withheld: sources disagree")} ${x.values.map(esc).join(" vs ")}` : esc([x.value, x.unit].filter(Boolean).join(" "))}${[x.market, x.detail].filter(Boolean).length ? ` — ${esc([x.market, x.detail].filter(Boolean).join(", "))}` : ""}${x.at ? ` <span class="pr-muted">(${esc(dateText(x.at))})</span>` : ""}${x.state === "before_current_version" ? ` ${tag("warn", "Before the current version")}` : ""}`;
  const applies = { unknown: tag("unknown", "Unknown"), not_applicable: "Does not apply", applies: "Applies" };
  const paramState = (p) => ({ effective: tag("good", "In effect"), scheduled: tag("warn", "Scheduled — not in effect"), replaced: tag("unknown", "Replaced"), proposed: tag("warn", "Proposed — not in effect"), conflicting: tag("warn", "Withheld: records disagree") })[p.state];
  const deployState = { current: tag("good", "Current"), scheduled: tag("warn", "Scheduled — not in effect"), superseded: tag("unknown", "Superseded"), conflicting: tag("warn", "Withheld: sources disagree") };
  const figure = (k) => d.liquidity[k] != null ? esc(d.liquidity[k]) : d.figures_not_applicable.includes(k) ? "Does not apply" : d.conflicts.some((c) => c.field === k) ? tag("warn", "Withheld: sources disagree") : tag("unknown", "Unknown");
  const affectedBooks = [...new Set(aff.affected.map((a) => a.book_id))].map((id) => openBook(id, DOSSIER_BOOKS, protoState.viewer, event)).filter(Boolean);
  $("#panel-protocol").innerHTML = `
  ${familySelect("pd-family")}
  <h3 class="pr-h3" id="pd-proto-h">${esc(d.protocol)} · ${esc(FAMILIES[d.kind])}</h3>
  <p class="pr-muted">Current implementation: <code>${esc(d.current_implementation || "unknown")}</code>. Assurance made against an earlier implementation is withheld, not carried forward.</p>
  ${table("Deployment intervals", ["Implementation", "From", "To", "Status"], d.deployments.map((x) => tr([`<code>${esc(x.implementation)}</code>`, esc(x.effective_from), esc(x.effective_to || "—"), deployState[x.state]])))}
  ${table("Assessments", ["Assessment", "Implementation", "Date", "Status"], d.assessments.map((a) => tr([esc(a.id), `<code>${esc(a.implementation)}</code>`, esc(a.date), a.status === "withheld" ? `${tag("unknown", "Withheld")} ${esc(label(a.reason))}` : tag("good", "Current")])))}
  ${table("Parameters", ["Parameter", "Market", "Value", "Date", "State"], d.parameters.map((p) => tr([esc(p.name), esc(p.market ?? "All"), esc(p.value), esc(p.effective_at || p.proposed_at || "—"), paramState(p)])))}
  ${table("Size and liquidity — separate figures, not interchangeable", ["Figure", "Value (USD)"], [["TVL", "tvl"], ["Available withdrawals", "available_withdrawals"], ["Credit limits", "credit_limits"], ["Debt outstanding", "debt_outstanding"]].map(([k, id]) => tr([esc(k), figure(id)])))}
  <p class="pr-muted">${d.liquidity.at ? `As of ${esc(dateText(d.liquidity.at))}. ` : ""}${esc(d.liquidity.note)}</p>
  ${d.conflicts.length ? `<p class="pr-warn" id="pd-conflict">Sources disagree: ${d.conflicts.map((c) => `${esc(label(c.field))} ${c.values.map(esc).join(" vs ")}`).join("; ")}. No single value is chosen.</p>` : ""}
  ${table("Audits", ["Reference", "Date", "Covers the current version?"], d.audits.map((a) => tr([esc(a.ref), esc(a.date), a.covers_current ? tag("good", "Yes") : tag("unknown", "No — earlier implementation")])))}
  <p class="pr-muted">${esc(AUDIT_NOTE)}</p>
  ${table("Risk dimensions for this market family", ["Dimension", "Applies?", "Evidence"], d.dimensions.map((x) => tr([esc(codeText(x.id)), applies[x.applicability] + (x.contradicted ? ` ${tag("warn", "Records conflict")}` : ""), x.evidence.length ? `<ul class="pd-evidence">${x.evidence.map((e) => `<li>${evidenceText(e)}</li>`).join("")}</ul>` : x.applicability === "not_applicable" ? "—" : tag("unknown", "No evidence")])))}
  ${table("Price sources by market", ["Market", "Source", "From", "To", "Status"], d.oracles.map((o) => tr([esc(o.market), esc(o.source), esc(o.effective_from), esc(o.effective_to || "—"), deployState[o.state]])))}
  <p class="pr-muted">Admin and ownership concentration: ${tag("unknown", label(d.ownership_concentration.state))} (${esc(label(d.ownership_concentration.reason || ""))}).</p>
  ${d.incidents.length ? table("Incidents", ["Incident", "Date"], d.incidents.map((x) => tr([esc(x.title), esc(x.at)]))) : `<p class="pr-muted">No incident is on record for this sample.</p>`}
  <h4 class="pr-h3">Control timeline</h4>
  <ol class="pr-list" id="pd-timeline">${d.control_timeline.map((e) => `<li>${esc(dateText(e.at.slice(0, 10)))} — ${esc(codeText(e.kind))} (${esc(whole(e))}): ${esc(e.detail)}</li>`).join("")}</ol>
  <fieldset class="pr-card"><legend class="pr-h3">Affected books</legend>
    <label class="pr-label" for="pd-event">Event</label>
    <select id="pd-event" class="pr-input" style="max-width:100%">${d.control_timeline.map((e, i) => `<option value="${i}"${i === chosen ? " selected" : ""}>${esc(dateText(e.at.slice(0, 10)))} — ${esc(codeText(e.kind))}: ${esc(e.detail)}</option>`).join("")}</select>
    <p class="pr-muted">Concerns ${esc(whole(event))}.</p>
    <label class="pr-label" for="pd-viewer">View as</label>
    <select id="pd-viewer" class="pr-input" style="max-width:320px">
      <option value="you"${protoState.viewer === "you" ? " selected" : ""}>You (member of the sample book)</option>
      <option value="nobody"${protoState.viewer === "nobody" ? " selected" : ""}>A viewer with no book access</option>
    </select>
    <div id="pd-affected" role="status">${aff.affected.length
      ? `<p>${aff.affected.length} position(s) in a book you can open: ${aff.affected.map((a) => `book ${esc(a.book_id)}, position ${esc(a.position_id)}`).join(", ")}.</p>${affectedBooks.map((b) => `<details class="pd-book" data-book="${esc(b.book_id)}"><summary>Open book ${esc(b.book_id)}</summary>${table(`Positions in ${b.book_id}`, ["Position", "Market", "This event"], b.positions.map((p) => tr([esc(p.position_id), esc(p.market), p.affected ? tag("warn", "Affected") : "Not affected"])))}</details>`).join("")}`
      : "<p>No book you can open is affected. Other books are not disclosed.</p>"}</div>
  </fieldset>
  <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pd-proto-report">Add dated evidence section to report</button></div>
  <p class="pr-muted" id="pd-proto-status"></p>`;
  onFamily("pd-family", "#pd-proto-h");
  $("#pd-event").onchange = (e) => { protoState.event = Number(e.target.value); renderProtocol(); $("#pd-event").focus(); say($("#pd-affected").textContent.trim()); };
  $("#pd-viewer").onchange = (e) => { protoState.viewer = e.target.value; renderProtocol(); $("#pd-viewer").focus(); say($("#pd-affected").textContent.trim()); };
  $("#pd-proto-report").onclick = () => toReport(protocolAttachment(evidenceSection(d, { cutoff: RESEARCH_AT }), { book_id: INBOX_BOOK.book_id }), "#pd-proto-status");
}

/* ---------------- #813 contracts and who controls them ---------------- */
function renderContracts() {
  const d = buildDossier(DOSSIERS[protoState.family], { at: RESEARCH_AT });
  const proxy = (c) => (c.proxy_pattern === "unknown" ? tag("unknown", "Not known") : c.proxy_pattern === "not_a_proxy" ? "No" : `Yes (${esc(label(c.proxy_pattern))})`);
  const version = (c) => (c.implementation === "not_applicable" ? "Its own code" : c.implementation === "unknown" ? tag("unknown", "Unknown") : `<code>${esc(c.implementation)}</code>`);
  const reading = (c) => (c.state === "value" || c.state === "none" ? esc(controlText(c.facet, c)) : tag(c.state === "conflicting" ? "warn" : "unknown", controlText(c.facet, c)))   // an absent control is a fact, not good news;
  $("#panel-contracts").innerHTML = `
  ${familySelect("pd-contract-family")}
  <h3 class="pr-h3" id="pd-contracts-h">${esc(d.protocol)} · contracts and who can change them</h3>
  ${table("Contracts", ["Contract", "Address", "Can be replaced?", "Version in use", "Observed"], d.contracts.map((c) => tr([esc(c.role), `<code style="overflow-wrap:anywhere">${esc(c.address)}</code>`, proxy(c), version(c), c.observed_at ? esc(dateText(c.observed_at)) : "—"])))}
  ${table("Controls", ["Contract", "Control", "What is known", "Observed", "Sources"], d.controls.map((c) => tr([esc(c.role), esc(codeText(c.facet)), reading(c), c.observed_at ? esc(dateText(c.observed_at.slice(0, 10))) : "—", esc(c.sources.join(", "))])))}
  <p class="pr-muted">“Checked and absent” and “not assessed” are different. The number of signers says nothing about whether they are independent of each other.</p>
  <p class="pr-muted">A change of any of these is on the control timeline of the Protocol tab, with the positions it touches.</p>`;
  onFamily("pd-contract-family", "#pd-contracts-h");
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

/* ---------------- #853–#855 portfolio events ---------------- */
const NEWS_FIXTURES = {
  incidents: "Reviewed sources admitted",
  onchain: "On-chain evidence only",
  removed: "Issuer source removed",
  none: "No admitted news",
};
const selectedNews = new URLSearchParams(location.search).get("news");
const newsState = { fixture: Object.hasOwn(NEWS_FIXTURES, selectedNews) ? selectedNews : "incidents", challenges: new Map() };
const reportsEnabled = $("#pd-root").dataset.newsReports === "true";

function comparisonCard(row) {
  return `<article class="pr-card">
    <h4 class="pr-h3">${esc(row.who)}</h4>
    <p class="pd-news-value">${row.value == null ? "—" : `${esc(row.value)} <small>USD</small>`}</p>
    <p>${tag(row.state === "confirmed" ? "good" : "warn", row.figure ?? row.label)}</p>
    ${row.state === "withheld" ? `<p class="pr-muted">${esc(row.label)}</p>` : ""}
    ${row.window ? `<dl class="pr-kv">
      <dt>Price definition</dt><dd>${esc(row.window)}</dd>
      <dt>Measurement</dt><dd>${esc(row.at || "Unknown")}</dd>
      <dt>Publication</dt><dd>${esc(row.published_at)}</dd>
      <dt>First observed</dt><dd>${esc(row.first_observed_at)}</dd>
    </dl>` : ""}
    ${row.text ? `<blockquote>${esc(row.text)}</blockquote>` : ""}
  </article>`;
}

function impactCard(incident) {
  const { impact } = incident;
  const holdings = impact.applied ? impact.effective_impacts : impact.proposed_impacts;
  return `<article class="pr-card">
    <h4 class="pr-h3">${esc(incident.subject)} · ${esc(label(incident.kind))}</h4>
    <p>${tag(impact.applied ? "good" : "warn", impact.applied ? "Effective impact" : "Proposed impact — shown, not applied")}</p>
    <p class="pr-muted">Observed ${esc(incident.observed_at)} · Effective ${esc(incident.effective_at || "unknown")}</p>
    <p class="pr-muted">${esc(impact.reason)} Independent observations: ${incident.independent_evidence}.</p>
    ${incident.dissent.length ? `<p class="pr-warn">Dissent: ${esc(incident.dissent.join("; "))}</p>` : ""}
    <ul class="pr-list">${holdings.map((row) => `<li>
      <strong>${esc(row.label)}</strong> ${row.wallet ? `<span class="pr-muted">· ${esc(row.wallet)}</span>` : ""}
      <dl class="pr-kv"><dt>Value (USD)</dt><dd>${row.value_before === null ? "Unavailable" : `${row.value_before} → ${row.value_after}`}</dd>
      ${row.hf_before === null ? "" : `<dt>Protocol HF</dt><dd>${row.hf_before} → ${row.hf_after}</dd>`}
      <dt>Paths</dt><dd>${row.paths.map((path) => esc(path)).join("<br>")}</dd></dl>
    </li>`).join("")}</ul>
    <p class="pr-muted">${impact.exposure_value === null ? "Exposure unavailable." : `Exposure through all paths: ${impact.exposure_value} USD, each holding counted once.`}
    ${impact.coverage === "partial" ? " Coverage is partial." : ""}</p>
    ${incident.challenge ? `<button type="button" class="pr-btn" data-news-challenge="${esc(incident.claim_id)}">Challenge this claim</button>` : ""}
  </article>`;
}

function connectChallenge(view, revision) {
  const dialog = $("#pd-news-dialog");
  const status = $("#pd-news-receipt");
  const submit = $("#pd-news-submit");
  const close = $("#pd-news-close");
  let opener, challengeKey;
  function showReceipt() {
    const receipt = newsState.challenges.get(challengeKey);
    status.textContent = receipt ? `Local challenge recorded · ${receipt}.` : "";
    submit.hidden = Boolean(receipt);
  }
  for (const button of dialog.parentElement.querySelectorAll("[data-news-challenge]")) {
    button.onclick = () => {
      const incident = view.incidents.find((claim) => claim.claim_id === button.dataset.newsChallenge);
      opener = button;
      challengeKey = `${revision}:${incident.claim_id}`;
      $("#pd-news-challenge-scope").textContent = `Book North · ${incident.subject} ${label(incident.kind)} · revision ${revision.slice(-16)} · cutoff ${INBOX_BOOK.cutoff}.`;
      showReceipt();
      dialog.showModal();
      (submit.hidden ? close : submit).focus();
    };
  }
  submit.onclick = () => {
    if (!newsState.challenges.has(challengeKey)) newsState.challenges.set(challengeKey, `case-${newsState.challenges.size + 1}`);
    showReceipt();
    close.focus();
  };
  close.onclick = () => dialog.close();
  dialog.addEventListener("close", () => opener?.focus());
}

function renderNews() {
  const at = INBOX_BOOK.cutoff;
  const ctx = { audience: "owner", territory: "EU", at, licenceCheck: fixtureLicenceCheck };
  const items = newsState.fixture === "none" ? [] : ITEMS;
  const sources = newsState.fixture === "onchain" ? SOURCES.filter((s) => s.kind === "onchain_event") : SOURCES;
  const initial = registerState(sources);
  const register = newsState.fixture === "removed" ? removeSource(initial, "src_issuer", at, items).state : initial;
  const cmp = newsComparison(register.sources, items, ctx);
  const visible = [...cmp.evidence, ...cmp.external];
  const showEvidence = $("#pd-news-evidence")?.open || (cmp.state === "unavailable" && cmp.evidence.length > 0);
  const evidence = visible.map((item) => ({
    report_id: item.item_id, first_observed_at: item.first_observed_at, claim: { subject: "SYNUSD" }, ...NEWS_LINEAGE[item.item_id],
  }));
  const view = incidentState({ claims: NEWS_CLAIMS, book: NEWS_BOOK, at, evidence });
  const comparisonInput = (id, figure) => {
    const item = visible.find((candidate) => candidate.item_id === id);
    if (!item) return null;
    const source = register.sources.find((candidate) => candidate.source_id === item.source_id);
    const mayQuote = decideUse(source, { ...ctx, use: "quote" }, { licenceCheck: fixtureLicenceCheck }).allowed;
    return { ...figure, ...itemTimes(item), text_denied: Boolean(figure.text) && !mayQuote };
  };
  const sbs = items.length ? sideBySide(comparisonInput("it_issuer", STATEMENT), comparisonInput("it_market_observation", OBSERVATION)) : null;
  const followUp = onArticleChanged(view, "it_issuer");
  const correction = followUp.marked_for_review.includes(NEWS_CORRECTION.claim_id) ? applyCorrection(NEWS_HISTORY, NEWS_CORRECTION) : null;
  const governance = GOVERNANCE.filter((event) => Date.parse(itemTimes(event).first_observed_at) <= Date.parse(at));
  const stage = correction ? governanceStage(governance, at) : null;
  const report = reportsEnabled ? outputItems(register, items, "export", { ...ctx, audience: "recipient" }) : null;
  const revision = newsIncidentAttachment(view, { book_id: INBOX_BOOK.book_id, at, comparison: sbs }).id;

  $("#panel-news").innerHTML = `
    <header class="pd-news-scroll" id="pd-news-heading">
      <a class="pd-news-back" href="/dashboard/portfolio/">Back to Portfolio</a>
      <h3 class="pr-h">Portfolio events</h3>
      <p class="pr-muted">Book North · Wallet A and Wallet B · Cutoff <time datetime="${esc(at)}">${esc(at)}</time></p>
      <p class="pr-muted">Research prototype · simulated data · no news feed, no remote browsing.</p>
      <label class="pr-label" for="pd-news-fixture">Sample</label>
      <select id="pd-news-fixture" class="pr-input" style="max-width:420px">${Object.entries(NEWS_FIXTURES).map(([k, v]) => `<option value="${k}"${k === newsState.fixture ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>
      <p id="pd-news-cmp" role="status" class="${cmp.state === "available" ? "pr-ok" : "pr-warn"}">${cmp.state === "available"
        ? `News comparison available from ${cmp.external.length} admitted external item(s). ${cmp.hidden_items} item(s) hidden.`
        : `News comparison unavailable. ${esc(cmp.reason)}${cmp.evidence.length ? " Admitted evidence is still shown." : ""}`}</p>
    </header>
    ${sbs ? `<section class="pd-news-scroll" id="pd-news-comparison" aria-labelledby="pd-news-comparison-h">
      <h3 class="pr-h" id="pd-news-comparison-h">Issuer statement and independent observation</h3>
      <div class="pd-news-grid">${sbs.rows.map(comparisonCard).join("")}</div>
      ${sbs.notes.map((note) => `<p class="pr-warn">${esc(note)}</p>`).join("")}
    </section>` : ""}
    ${view.state === "no_news" ? `<p class="pr-ok" id="pd-news-state">${esc(view.message)}</p>` : `
      <section class="pd-news-scroll" id="pd-news-impact" aria-labelledby="pd-news-impact-h">
        <h3 class="pr-h" id="pd-news-impact-h">Affected holdings</h3>
        <div class="pd-news-grid">${view.incidents.map(impactCard).join("")}</div>
      </section>`}
    ${correction ? `<section class="pd-news-scroll" id="pd-news-correction" aria-labelledby="pd-news-correction-h">
      <h3 class="pr-h" id="pd-news-correction-h">Correction timeline</h3>
      <p class="pr-muted">${esc(correction.record.correction_id)} · <time datetime="${esc(correction.record.at)}">${esc(correction.record.at)}</time> · ${correction.inference_calls} inference calls</p>
      <ul class="pr-list">${correction.records.map((record) => `<li><strong>${esc(record.id)}</strong><br>${esc(record.needs_review ? "Flagged for review" :
        record.replay === "revoked" ? `Replay revoked: ${record.revoked_reason}` : record.correction_links?.[0].note ?? "Linked")}</li>`).join("")}</ul>
      <details><summary class="pd-news-summary">Governance history · ${esc(stage.label)}</summary>
        <ul class="pr-list">${governance.map((event) => `<li>${esc(event.stage)} · first observed ${esc(event.first_observed_at)}</li>`).join("")}</ul>
      </details>
    </section>` : ""}
    <details id="pd-news-evidence"${showEvidence ? " open" : ""}>
      <summary class="pd-news-summary">Evidence times and source lineage</summary>
      <p class="pr-muted">${visible.some((item) => item.item_id === "it_issuer_copy") && visible.some((item) => item.item_id === "it_issuer") ? "The issuer notice and the wire copy share one disclosure root." : ""}</p>
      ${table("Evidence shown in this view", ["Item", "Occurred", "Published", "First observed", "Effective", "Corrected", "Knowledge cutoff", "Origin"], visible.map((item) => {
        const title = item.attribution ? `${item.title} · ${item.attribution}` : item.title;
        return tr([esc(title), ...Object.values(itemTimes(item)).map((time) => esc(time)), esc(NEWS_LINEAGE[item.item_id]?.origin_ref ?? "Uncertain")]);
      }))}
    </details>
    ${report ? `<section class="pd-news-scroll" id="pd-news-report-actions" aria-labelledby="pd-news-report-h">
      <h3 class="pr-h" id="pd-news-report-h">Report evidence</h3>
      <p class="pr-muted">${report.items.length ? "The report uses evidence permitted for redistribution." : "No news evidence is cleared for redistribution. You can still open deterministic reports."}</p>
      <div class="pr-actions"><button type="button" class="pr-btn pr-btn--primary" id="pd-news-report" ${report.items.length ? "" : "disabled"}>Add news evidence to report</button>
        <a class="pd-news-back" href="/dashboard/reports/">Open Reports</a></div>
      <p class="pr-muted" id="pd-news-status" role="status"></p>
    </section>` : ""}
    <dialog class="pr-card pd-news-dialog" id="pd-news-dialog" aria-labelledby="pd-news-dialog-h">
      <h3 class="pr-h" id="pd-news-dialog-h">Challenge this claim</h3>
      <p id="pd-news-challenge-scope"></p>
      <p class="pr-muted">This rehearsal keeps the case in this page. It sends no request and changes no calculation.</p>
      <p class="pr-ok" id="pd-news-receipt" role="status"></p>
      <button type="button" class="pr-btn pr-btn--primary" id="pd-news-submit">Record local challenge</button>
      <button type="button" class="pr-btn" id="pd-news-close">Back to incident</button>
    </dialog>`;
  $("#pd-news-fixture").onchange = (event) => {
    newsState.fixture = event.target.value;
    const url = new URL(location.href);
    if (newsState.fixture === "incidents") url.searchParams.delete("news");
    else url.searchParams.set("news", newsState.fixture);
    history.replaceState(null, "", url);
    renderNews();
    $("#pd-news-fixture").focus();
    say($("#pd-news-cmp").textContent);
  };
  connectChallenge(view, revision);
  if (report?.items.length) $("#pd-news-report").onclick = () => {
    const safeReport = incidentState({ book: NEWS_BOOK, at });
    toReport(newsIncidentAttachment(safeReport, { book_id: INBOX_BOOK.book_id, at, evidence: report.items }), "#pd-news-status");
  };
}

renderProtocol(); renderContracts(); renderClass(); renderExposure(); renderNews();
const start = tabs.find((t) => t.id === "tab-" + location.hash.slice(1));
if (start) selectTab(start, false);
