// assets/js/pro/inbox-app.js
// ----------------------------------------------------------------------------
// The risk inbox screen (/dashboard/inbox/, behind `pro_shell`):
//   Loans and holdings (#810)  buildInbox, stressPosition, comparisonDraft
//   Alert cases (#811)         offeredRules, createCaseBook
//   Coverage (#812)            createLedger
// Every figure comes from those tested modules over synthetic sample data
// (screen-samples.js), labelled as such. No request is made. The controls that
// switch the sample to another state are for reviewers and need ?review=1.
// ----------------------------------------------------------------------------

import { buildInbox, stressPosition, parseShock, comparisonDraft, STRESS_PRESETS } from "./inbox.js";
import { offeredRules, createCaseBook, RULE_CATALOG } from "./alert-cases.js";
import { createLedger } from "./coverage-ledger.js";
import { esc } from "./export.js";
import { incidentAttachment, attachmentHandoff } from "./attachments.js";
import { dateText, codeText, capital, uncapital, percentText, moneyText, healthText, protocolText, marketText, isReview } from "./readable.js";
import { SAMPLE_NOTICE, NOW, INBOX_OBSERVATIONS, INBOX_BOOK, CASE_EVENTS, CASE_DELIVERIES, LEDGER_FIXTURES, LEDGER_LP, LEDGER_CONTEXTS } from "./screen-samples.js";

const $ = (s, r = document) => r.querySelector(s);
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
const REVIEW = isReview();
const clone = (o) => JSON.parse(JSON.stringify(o));
$("#pi-notice").textContent = SAMPLE_NOTICE;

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

/* ---------------- #810 loans and holdings ---------------- */
const state = { filter: "all", outage: false, open: null, shock: "-0.15", custom: "" };
const statusClass = (s) => ({ scenario_breach: "bad", breach: "bad", at_threshold: "warn", above_threshold: "good", no_debt: "good" }[s] || "unknown");
const statusText = (s) => ({ scenario_breach: "Below threshold in this scenario", at_threshold: "At the liquidation threshold", above_threshold: "Above threshold", no_debt: "No debt, so no health factor" }[s] || codeText(s));

const changeText = (shock) => (Number(shock) === 0 ? "unchanged" : (Number(shock) > 0 ? "+" : "") + percentText(shock).replace("-", "−"));

function observations() {
  const obs = clone(INBOX_OBSERVATIONS);
  if (state.outage) obs[0] = { ...obs[0], source_state: "outage", last_observation: { at: "2026-12-10T11:58:00Z", health_factor: "1.25" } };
  return obs;
}
function renderRisk() {
  const filter = state.filter === "all" ? undefined : { status: state.filter };
  const ib = buildInbox(observations(), filter ? { filter } : {});
  const rows = [...ib.risk, ...ib.data_quality];
  const p = $("#panel-risk");
  p.innerHTML = `
  <h3 class="pr-h3">Loans and holdings</h3>
  <div class="pr-actions">
    <label class="pr-label" for="pi-filter" style="margin-right:8px">Show</label>
    <select id="pi-filter" class="pr-input" style="max-width:220px">
      <option value="all"${state.filter === "all" ? " selected" : ""}>Everything</option>
      <option value="assessed"${state.filter === "assessed" ? " selected" : ""}>Assessed only</option>
      <option value="missing"${state.filter === "missing" ? " selected" : ""}>No price</option>
      <option value="unsupported"${state.filter === "unsupported" ? " selected" : ""}>Unsupported</option>
    </select>
    ${REVIEW ? `<button type="button" class="pr-btn" id="pi-outage" aria-pressed="${state.outage}">Simulate a source outage</button>` : ""}
  </div>
  <p class="pr-warn" id="pi-summary" role="status">${esc(ib.summary.replace(/\.$/, ""))}${ib.complete ? "" : ". Not a complete book."}</p>
  <ul class="pr-list" id="pi-rows">${rows.map((r) => `<li>
    <strong>${esc(r.label)}</strong> <span class="pr-muted">${r.queue === "risk" ? "Risk" : "Data quality"}</span><br>
    ${r.current ? (r.current.no_debt ? "No debt" : `Health factor ${esc(healthText(r.current.health_factor))} · loan to value ${esc(percentText(r.current.ltv))} · buffer ${esc(moneyText(r.current.buffer))}`)
      : `<span class="pr-state pr-state--unknown">No current value</span>: ${esc(uncapital(codeText(r.reason || r.status)))}`}
    ${r.dated ? `<br><span class="pr-muted">Last trusted reading, ${esc(dateText(r.last_trusted_at))}: health factor ${esc(healthText(r.dated.health_factor))}. It is not current.</span>` : r.last_trusted_at ? `<br><span class="pr-muted">Read ${esc(dateText(r.last_trusted_at))}</span>` : ""}
    ${r.current && !r.current.no_debt ? `<br><button type="button" class="pr-btn" data-open="${esc(r.id)}">Open loan detail</button>` : ""}
  </li>`).join("") || '<li>Nothing matches this filter.</li>'}</ul>
  <div id="pi-detail"></div>`;
  $("#pi-filter").onchange = (e) => { state.filter = e.target.value; renderRisk(); $("#pi-filter").focus(); say($("#pi-summary").textContent); };
  if (REVIEW) $("#pi-outage").onclick = () => { state.outage = !state.outage; renderRisk(); $("#pi-outage").focus(); say(state.outage ? "Outage: the current value is removed, the dated observation stays." : "Source restored."); };
  p.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => { state.open = b.dataset.open; renderDetail(); $("#pi-detail-h").focus(); }));
  if (state.open) renderDetail();
}
function renderDetail() {
  const obs = INBOX_OBSERVATIONS.find((o) => o.id === state.open);
  if (!obs) return;
  const shock = state.shock;
  const r = stressPosition(obs, shock);
  const base = stressPosition(obs, "0");
  $("#pi-detail").innerHTML = `
  <h3 class="pr-h3" id="pi-detail-h" tabindex="-1">${esc(obs.label)}</h3>
  <dl class="pr-kv"><dt>Collateral</dt><dd>${esc(moneyText(obs.legs[0].value))}, liquidated above ${esc(percentText(obs.legs[0].liquidation_threshold))} loan to value</dd>
  <dt>Debt</dt><dd>${esc(moneyText(obs.legs[1].value))}</dd><dt>Now</dt><dd>${base.health_factor == null ? "No health factor" : `Health factor ${esc(healthText(base.health_factor))}`}</dd><dt>Data up to</dt><dd>${esc(dateText(INBOX_BOOK.cutoff))}</dd></dl>
  <fieldset class="pr-card" style="margin:8px 0"><legend class="pr-h3">Collateral price scenario</legend>
    <div class="pr-actions">${STRESS_PRESETS.map((s) => `<button type="button" class="pr-btn" data-shock="${s.shock}" aria-pressed="${s.shock === shock}">${esc(s.label)}</button>`).join("")}</div>
    <label class="pr-label" for="pi-custom">Custom change (for example −12%)</label>
    <input id="pi-custom" class="pr-input" inputmode="decimal" value="${esc(state.custom)}" aria-describedby="pi-custom-err">
    <p id="pi-custom-err" class="pr-muted"></p>
  </fieldset>
  <p class="pr-state pr-state--${statusClass(r.status)}" id="pi-result" role="status">Collateral ${esc(changeText(shock))}. ${esc(statusText(r.status))}: ${r.health_factor == null ? "no health factor" : `health factor ${esc(healthText(r.health_factor))}`}${r.buffer != null ? ` · buffer ${esc(moneyText(r.buffer))}` : ""}${r.ltv != null ? ` · loan to value ${esc(percentText(r.ltv))}` : ""}</p>
  <p class="pr-muted">Assumption: every collateral value changes by the same percentage; the liquidation threshold does not change.</p>
  <button type="button" class="pr-btn pr-btn--primary" id="pi-to-report">Add this comparison to a report</button>`;
  $("#pi-detail").querySelectorAll("[data-shock]").forEach((b) => (b.onclick = () => { state.shock = b.dataset.shock; state.custom = ""; renderDetail(); $(`#pi-detail [data-shock="${state.shock}"]`).focus(); say($("#pi-result").textContent); }));
  $("#pi-custom").onchange = (e) => {
    // Typed without a sign, −1 is one percent, not everything.
    const s = parseShock(e.target.value.trim().replace(/([^%])$/, "$1%"));
    if (s == null) { $("#pi-custom-err").textContent = "Enter a change between −100% and +100%, for example −12%."; e.target.setAttribute("aria-invalid", "true"); return; }
    state.shock = s; state.custom = e.target.value; renderDetail(); $("#pi-custom").focus(); say($("#pi-result").textContent);
  };
  $("#pi-to-report").onclick = () => {
    const pct = Math.round(Number(state.shock) * 100);
    const scen = [{ id: "s_" + String(state.shock).replace(/[^0-9]/g, ""), shock: state.shock, label: `${pct > 0 ? "+" : "−"}${Math.abs(pct)}%` }];
    const input = comparisonDraft(obs, scen, INBOX_BOOK);
    const view = { source: "inbox", route: "/dashboard/inbox/", book_id: INBOX_BOOK.book_id, cutoff: INBOX_BOOK.cutoff,
      selected: input.positions.map((x) => ({ id: x.id, kind: "position", label: `${obs.label} · ${x.kind}` })), excluded: [] };
    try { sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify({ schema: "report-handoff/1", view, input })); }
    catch { say("This browser blocked session storage; open Reports and start from the Lending stress template instead."); return; }
    location.href = "/dashboard/reports/?from=inbox&template=lending_stress";
  };
}

/* ---------------- #811 alert cases ---------------- */
let book = null;
async function seedCases() {
  book = createCaseBook();
  for (const e of CASE_EVENTS) book.ingest(e);
  const first = book.all()[0].id;
  for (const d of CASE_DELIVERIES) await book.deliver(first, { ...d.destination, send: async () => d.result }, { at: d.at, quiet: d.quiet });
}
const ruleText = (id) => RULE_CATALOG.find((r) => r.id === id)?.label || codeText(id);
const subjectText = (id) => INBOX_OBSERVATIONS.find((o) => o.id === id)?.label || "a position that is not in this sample";
const EVENT_TEXT = { fired: "Alert fired", recovered: "Back to normal", interrupted: "Monitoring stopped", resumed: "Monitoring resumed", replaced: "Reading replaced", retracted: "Reading withdrawn" };
const DELIVERY_TEXT = { suppressed_quiet_hours: "held back, quiet hours", blocked: "blocked", delivered: "delivered", failed: "failed" };
const byText = (who) => (who === "you" ? "You" : who);
const caseState = { protocol: "compound-v3", open: null };
function renderCases() {
  const rules = offeredRules(caseState.protocol);
  const p = $("#panel-cases");
  p.innerHTML = `
  <h3 class="pr-h3">Rules offered for a protocol</h3>
  <label class="pr-label" for="pc-proto">Protocol</label>
  <select id="pc-proto" class="pr-input" style="max-width:260px">${["aave-v3", "compound-v3", "spark", "morpho-blue"].map((x) => `<option value="${x}"${x === caseState.protocol ? " selected" : ""}>${esc(protocolText(x))}</option>`).join("")}</select>
  <ul class="pr-list">${rules.map((r) => `<li><strong>${esc(r.label)}</strong> — ${r.enabled ? '<span class="pr-state pr-state--good">Available</span>' : `<span class="pr-state pr-state--unknown">Not available</span>: we do not collect this for ${esc(protocolText(caseState.protocol))} yet, so the rule could never fire.`}</li>`).join("")}</ul>
  <h3 class="pr-h3">Cases</h3>
  <ul class="pr-list">${book.all().map((c) => `<li><strong>${esc(ruleText(c.rule_id))}</strong> on ${esc(subjectText(c.subject))} · <span class="pr-state pr-state--${c.state === "closed" ? "good" : c.state === "open" ? "bad" : "warn"}">${esc(codeText(c.state))}</span> · opened ${esc(dateText(c.opened_at))} · ${c.events.length} ${c.events.length === 1 ? "event" : "events"}
    <br><button type="button" class="pr-btn" data-case="${esc(c.id)}" aria-expanded="${caseState.open === c.id}">Open case</button></li>`).join("")}</ul>
  <div id="pc-detail"></div>`;
  $("#pc-proto").onchange = (e) => { caseState.protocol = e.target.value; renderCases(); $("#pc-proto").focus(); };
  p.querySelectorAll("[data-case]").forEach((b) => (b.onclick = () => { caseState.open = b.dataset.case; renderCases(); $("#pc-detail-h")?.focus(); }));
  if (caseState.open) renderCaseDetail();
}
function renderCaseDetail() {
  const c = book.get(caseState.open);
  const s = book.reportSection(c.id);
  $("#pc-detail").innerHTML = `
  <h3 class="pr-h3" id="pc-detail-h" tabindex="-1">${esc(ruleText(c.rule_id))} on ${esc(subjectText(c.subject))}</h3>
  <dl class="pr-kv"><dt>State</dt><dd>${esc(codeText(c.state))}</dd><dt>First fired</dt><dd>${esc(dateText(s.original_event.at))}</dd>
  <dt>Acknowledged</dt><dd>${c.ack ? `${esc(byText(c.ack.by))}, ${esc(dateText(c.ack.at))}` : "Not yet"}</dd><dt>Assigned</dt><dd>${esc(c.assignee ? byText(c.assignee) : "Nobody")}</dd>
  <dt>Deliveries</dt><dd>${s.deliveries.map((d) => `${esc(capital(d.destination))}: ${esc(DELIVERY_TEXT[d.outcome] || codeText(d.outcome))}`).join("; ") || "None"} (${s.delivered_count} delivered)</dd></dl>
  ${s.unreported_gaps.length ? `<p class="pr-warn">Monitoring gap: ${s.unreported_gaps.map((g) => `${esc(dateText(g.from))} to ${g.to ? esc(dateText(g.to)) : "now"}. ${esc(codeText(g.reason))}`).join("; ")}. Nothing was checked in that time.</p>` : ""}
  ${s.replacement ? `<p class="pr-warn">Corrected ${esc(dateText(s.replacement.at))}: the first reading was replaced. ${esc(codeText(s.replacement.reason))}. The original time is kept.</p>` : ""}
  ${s.retraction ? `<p class="pr-warn">The reading that set this off was withdrawn, ${esc(dateText(s.retraction.at))}.</p>` : ""}
  <h4 class="pr-h3">Timeline</h4>
  <ol class="pr-list">${c.events.map((e) => `<li>${esc(dateText(e.at))}: ${esc(EVENT_TEXT[e.kind] || codeText(e.kind))}${e.reason ? ` (${esc(uncapital(codeText(e.reason)))})` : ""}${e.note ? `. ${esc(capital(e.note))}` : ""}</li>`).join("")}</ol>
  <div class="pr-actions">
    <button type="button" class="pr-btn" id="pc-ack"${c.ack ? " disabled" : ""}>Acknowledge</button>
    <button type="button" class="pr-btn" id="pc-assign">Assign to me</button>
    <button type="button" class="pr-btn" id="pc-close"${c.state === "closed" ? " disabled" : ""}>Close case</button>
    <button type="button" class="pr-btn pr-btn--primary" id="pc-to-report">Add incident to report</button>
  </div>
  <p class="pr-muted" id="pc-to-report-note">The report keeps this case as it is now: original times, gaps, corrections and delivery receipts, dated and frozen. Later changes to the case need a new report revision.</p>
  ${REVIEW ? `<details><summary class="pr-btn">Incident section as it appears in an exported report</summary><pre style="white-space:pre-wrap;font-size:12px">${esc(JSON.stringify({ case_id: s.case_id, original_event: s.original_event, timeline: s.timeline, unreported_gaps: s.unreported_gaps, replacement: s.replacement, explanation: s.explanation }, null, 2))}</pre></details>` : ""}`;
  $("#pc-ack").onclick = () => { book.ack(c.id, "you", NOW); renderCases(); $("#pc-detail-h").focus(); say("Acknowledged. The case stays open until it recovers or you close it."); };
  $("#pc-assign").onclick = () => { book.assign(c.id, "you", "you", NOW); renderCases(); $("#pc-detail-h").focus(); say("Assigned to you; the reassignment is recorded."); };
  $("#pc-close").onclick = () => { book.close(c.id, NOW); renderCases(); $("#pc-detail-h").focus(); say("Case closed. Its history is kept."); };
  $("#pc-to-report").onclick = () => {
    const att = incidentAttachment(book.reportSection(c.id), { book_id: INBOX_BOOK.book_id });
    const h = attachmentHandoff({ source: "inbox", route: "/dashboard/inbox/#cases", book_id: INBOX_BOOK.book_id, cutoff: att.as_of, attachments: [att] });
    try { sessionStorage.setItem("defiscoring.pro.handoff", JSON.stringify(h)); }
    catch { say("This browser blocked session storage, so the incident could not be carried to Reports."); return; }
    location.href = "/dashboard/reports/?from=inbox&template=personal_risk_review";
  };
}

/* ---------------- #812 coverage ---------------- */
const covState = { fixture: "LP-heavy (1 active, 19 unchecked)", from: "2026-01-01", to: "2026-12-01" };
function ledgerFor(name) {
  const L = createLedger("sample");
  for (const r of LEDGER_FIXTURES[name]) L.record({ ...r, at: NOW });
  if (name.startsWith("LP-heavy")) {
    L.setLp("lp0", "active"); for (let i = 1; i <= LEDGER_LP.unchecked; i++) L.setLp(`lp${i}`, "unchecked");
    for (const c of LEDGER_CONTEXTS) L.setContext(c);
  }
  return L;
}
const CONTEXT_TEXT = { eoa: "Ordinary wallet", delegated: "Wallet with delegated code", smart_account: "Smart account", unknown: "Not known" };
const covText = (c) => c.state === "assessed" ? "Assessed" : c.state === "observed_zero" ? "Checked: nothing held" : "Unknown";
function renderCoverage() {
  const L = ledgerFor(covState.fixture);
  const cov = L.marketCoverage(), sm = L.summary();
  const cmp = L.comparable(covState.from, covState.to);
  $("#panel-coverage").innerHTML = `
  <h3 class="pr-h3">Wallet coverage</h3>
  ${REVIEW ? `<label class="pr-label" for="pv-fixture">Sample address</label>
  <select id="pv-fixture" class="pr-input" style="max-width:340px">${Object.keys(LEDGER_FIXTURES).map((k) => `<option${k === covState.fixture ? " selected" : ""}>${esc(k)}</option>`).join("")}</select>` : ""}
  <p class="pr-muted">An address that is watched, which does not prove who owns it. The list can have gaps in its history.</p>
  <div class="pr-table-wrap"><table class="pr-table pr-stack"><caption class="sr-only">Coverage by market</caption><thead><tr><th scope="col">Market</th><th scope="col">Coverage</th><th scope="col">Why</th><th scope="col">Last successful read</th></tr></thead>
  <tbody>${cov.map((c) => `<tr><th scope="row">${esc(marketText(c.market))}</th><td data-label="Coverage" class="pr-state pr-state--${c.state === "assessed" ? "good" : c.state === "observed_zero" ? "good" : "unknown"}">${covText(c)}</td><td data-label="Why">${esc(c.reason ? codeText(c.reason) : "")}</td><td data-label="Last successful read">${c.last_success ? esc(dateText(c.last_success)) : "None"}</td></tr>`).join("")}</tbody></table></div>
  <dl class="pr-kv"><dt>Liquidity positions</dt><dd>${esc(sm.lp.label)}</dd><dt>First seen</dt><dd>${esc(sm.first_seen.label)}</dd>
  <dt>Allowances</dt><dd>${sm.allowances.length ? sm.allowances.map((a) => `${esc(marketText(a.market || ""))} (this page cannot change it)`).join("; ") : "None found"}</dd>
  <dt>Account type history</dt><dd>${sm.contexts.length ? sm.contexts.map((c, i) => `${esc((i ? uncapital : String)(CONTEXT_TEXT[c.context] || codeText(c.context)))}${c.version ? ", version " + esc(String(c.version).replace(/^v/, "")) : ""}, from ${esc(dateText(c.at))}`).join("; then ") : "Not observed"}</dd>
  <dt>Not assessed</dt><dd>${sm.omissions.length} ${sm.omissions.length === 1 ? "market" : "markets"}, listed above with the reason</dd></dl>
  <fieldset class="pr-card"><legend class="pr-h3">Can two dates be compared as one behaviour?</legend>
    <label class="pr-label" for="pv-from">From</label><input id="pv-from" class="pr-input" type="date" value="${esc(covState.from)}">
    <label class="pr-label" for="pv-to">To</label><input id="pv-to" class="pr-input" type="date" value="${esc(covState.to)}">
    <p role="status" class="${cmp.ok ? "pr-ok" : "pr-warn"}" id="pv-cmp">${cmp.ok ? "Yes: the account type did not change in this window." : cmp.reason === "execution_context_unknown" ? "No: the account type was not observed for all of this window." : "No: the account type changed in this window."}</p>
  </fieldset>`;
  if (REVIEW) $("#pv-fixture").onchange = (e) => { covState.fixture = e.target.value; renderCoverage(); $("#pv-fixture").focus(); };
  $("#pv-from").onchange = (e) => { covState.from = e.target.value; renderCoverage(); $("#pv-from").focus(); say($("#pv-cmp").textContent); };
  $("#pv-to").onchange = (e) => { covState.to = e.target.value; renderCoverage(); $("#pv-to").focus(); say($("#pv-cmp").textContent); };
}

await seedCases();
renderRisk(); renderCases(); renderCoverage();
const start = tabs.find((t) => t.id === "tab-" + location.hash.slice(1));
if (start) selectTab(start, false);
