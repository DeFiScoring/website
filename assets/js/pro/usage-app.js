// assets/js/pro/usage-app.js
// ----------------------------------------------------------------------------
// Usage and AI costs screen (#856, #860, #861). Renders usage-view.js over the
// frozen contract output in usage-sample.js. Nothing here reserves, charges or
// sends anything: accepting a price shows the receipt the contracts produced
// for that acceptance. The sample state lives in the URL (?scenario=) so a
// reload or a shared link opens the same state.
// ----------------------------------------------------------------------------

import { USAGE_SAMPLE as S } from "./usage-sample.js";
import { rightsRows, quoteRows, acceptanceState, expiresIn, receiptRows, statementView, parseCeiling, recurringActions, reasonText, moneyText, STATE_TABLE } from "./usage-view.js";
import { esc } from "./export.js";
import { walletCapacity } from "./wallet-capacity.js";

const $ = (s, r = document) => r.querySelector(s);
const live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };

const SCENARIOS = {
  default: "Default: enough allowance",
  tight: "Allowance short: smaller price offered",
  none: "Zero hosted balance: included calculation only",
  expired: "Price expired",
  viewer: "Signed in as a report viewer, not the payer",
  paused: "Weekly review paused by a plan change",
  unavailable: "Usage data unavailable",
};
const sel = $("#pu-scenario");
sel.innerHTML = Object.entries(SCENARIOS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("");
const qs = new URLSearchParams(location.search);
const scenario = Object.hasOwn(SCENARIOS, qs.get("scenario")) ? qs.get("scenario") : "default";
sel.value = scenario;
sel.addEventListener("change", () => {
  const p = new URLSearchParams(location.search);
  if (sel.value === "default") p.delete("scenario"); else p.set("scenario", sel.value);
  location.search = p.toString();
});

const CLOCK = Date.parse(S.clock);
let quote = scenario === "tight" ? S.tight : scenario === "none" ? S.none : S.quote;
let quoteAccepted = false;
const now = scenario === "expired" ? Date.parse(S.quote.expires_at) : CLOCK;
const billingExampleAvailable = scenario !== "viewer" && scenario !== "unavailable";

$("#pu-notice").textContent = `${S.label}. Simulated clock ${S.clock.replace("T", " ").replace(".000Z", " UTC")}. Price book ${S.price_book.revision}: ${S.price_book.note}`;
$("#pu-book").textContent = scenario === "viewer" ? "Book North · report viewer · December 2026." : "Book North · payer: Book North owner · December 2026.";

/* ---------------- plan rights ---------------- */
const accounts = { free: "Free", pro: "Pro", plus: "Plus", organization: "Organization (Enterprise)", expired: "Expired", restricted: "Restricted" };
const account = $("#pu-account");
account.innerHTML = Object.entries(accounts).map(([id, text]) => `<option value="${id}">${esc(text)}</option>`).join("");
account.value = Object.hasOwn(accounts, qs.get("account")) ? qs.get("account") : scenario === "viewer" ? "restricted" : "pro";
const reportsEnabled = $("#pu-root").dataset.reportPreview === "true";

function rememberSample(name, value) {
  const url = new URL(location.href);
  url.searchParams.set(name, value);
  history.replaceState(null, "", url);
}

function renderRights() {
  const kind = account.value;
  const plan = S.accounts[kind];
  const positions = new Map(plan.legacy_reports.map((right) => [right.action, right]));
  const rights = reportsEnabled ? plan.rights : plan.rights.map((right) => positions.get(right.action) || right);
  const price = plan.invoice.subscription.list_price_usd_month;
  const fee = ["expired", "restricted"].includes(kind) ? "Previous term unavailable" : price === null ? "Contract pricing" : `USD ${price} per month`;
  $("#pu-plan-limits").innerHTML = [
    ["Monthly plan", fee], ["Linked limit", plan.limits.linked.toLocaleString("en-US")],
    ["Watched limit", plan.limits.watched.toLocaleString("en-US")], ["Legacy explanations", `${plan.invoice.legacy_explanations.included.toLocaleString("en-US")} per day`],
  ].map(([name, value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join("");
  $("#pu-rights tbody").innerHTML = rightsRows({ rights }).map((right) =>
    `<tr><th scope="row" data-label="Action">${esc(right.label)}</th><td data-label="Uses"><span class="pr-state pr-state--${right.allowed && !right.ai ? "good" : "warn"}">${esc(right.uses)}</span></td><td data-label="Detail">${esc(right.detail)}</td></tr>`).join("");
  const personal = rights.find((right) => right.action === "report_save");
  const lead = $("#pu-plan-lead");
  lead.className = personal.allowed ? "pr-ok" : "pr-warn";
  lead.textContent = personal.allowed ? "Personal PDF, CSV and JSON reports are included. You can save and export with zero hosted balance and no reviewer seat."
    : kind === "expired" ? reasonText(personal.reason)
    : !reportsEnabled && kind !== "restricted" ? "The solo Pro reports preview is disabled. The existing Plus and Organization PDF benefit still appears in pricing."
    : reasonText(personal.reason);
  const reports = $("#pu-plan-reports");
  if (reports) reports.hidden = scenario === "viewer" || (!personal.allowed && kind !== "expired");
  $("#pu-invoice-boundary").textContent = plan.invoice.checkout_dependency === "unresolved"
    ? "Checkout is unresolved. The monthly plan, legacy allowance, API request quota and hosted usage have separate lines. Provider payments are disabled."
    : reasonText(S.collection);
}

account.addEventListener("change", () => { rememberSample("account", account.value); renderRights(); });
renderRights();

/* ---------------- linked and watched capacity rehearsal ---------------- */
const transition = $("#pu-transition");
const capacityForm = $("#pu-capacity-form");
const capacityResult = $("#pu-capacity-result");
const selectionStatus = $("#pu-selection-status");
const checkedWallets = () => [...capacityForm.querySelectorAll("input:checked")].map((input) => input.value);
const capacityLimit = () => S.accounts[transition.value].limits;
transition.value = ["plus", "pro", "expired"].includes(qs.get("change")) ? qs.get("change") : "plus";

function updateWalletSelection() {
  const keep = capacityLimit().linked;
  const chosen = checkedWallets().length;
  selectionStatus.textContent = S.capacity.linked.length > keep
    ? `Choose exactly ${keep} to stay active (${chosen} selected). The other links keep their history.`
    : "All 10 links fit at renewal.";
}

function renderWalletOptions() {
  const needsSelection = S.capacity.linked.length > capacityLimit().linked;
  $("#pu-wallets").hidden = !needsSelection;
  $("#pu-wallet-options").innerHTML = needsSelection ? S.capacity.linked.map((wallet) =>
    `<label><input type="checkbox" value="${esc(wallet)}">${esc(wallet)}</label>`).join("") : "";
  capacityResult.hidden = true;
  updateWalletSelection();
}

transition.addEventListener("change", () => { rememberSample("change", transition.value); renderWalletOptions(); });
$("#pu-wallet-options").addEventListener("change", () => { capacityResult.hidden = true; updateWalletSelection(); });
capacityForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const selection = checkedWallets();
  const result = walletCapacity(S.capacity, capacityLimit(), selection.length ? selection : null);
  if (!result.ok) {
    capacityResult.hidden = true;
    selectionStatus.textContent = `Select exactly ${result.keep} linked wallets first. No changes were previewed.`;
    capacityForm.querySelector("input")?.focus();
    return;
  }
  const { linked, watched, scheduled } = result;
  capacityResult.innerHTML = `<div class="pr-ok">Preview ready. All wallet history is kept.</div>
    <dl class="pr-kv"><dt>Active links (${linked.active.length})</dt><dd>${esc(linked.active.join(", "))}</dd>
      <dt>Inactive links (${linked.inactive_history_kept.length})</dt><dd>${esc(linked.inactive_history_kept.join(", ") || "None")}</dd>
      <dt>Watched wallets</dt><dd>${watched.active.length} active · ${watched.paused_history_kept.length} paused</dd></dl>
    <ul class="pr-list">${scheduled.map((entry) => `<li>${esc(entry.label)} · ${entry.state === "paused_over_capacity" ? "Paused above the limit" : "Remains active"}</li>`).join("")}</ul>`;
  capacityResult.hidden = false;
  capacityResult.focus();
});
renderWalletOptions();

/* ---------------- quote and explicit acceptance ---------------- */
function renderQuote() {
  const est = moneyText(quote.estimate), max = moneyText(quote.maximum), left = moneyText(quote.remaining_allowance);
  $("#pu-quote-sum").innerHTML = [
    ["Estimated cost", `${est.text}${est.note ? ` (${est.note})` : ""}`],
    ["Hard maximum", `<span class="pu-big">${esc(max.text)}</span>${max.note ? ` (${esc(max.note)})` : ""}`],
    ["Price valid for", esc(expiresIn(quote, now))],
    ["AI allowance left this month", esc(left.text)],
    ["Price book", esc(quote.rate_revision)],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("");
  $("#pu-quote-lines tbody").innerHTML = quoteRows(quote).map((l) =>
    `<tr><th scope="row" data-label="Task">${esc(l.task)}</th><td data-label="Model">${esc(l.model)}</td><td data-label="Rates">${esc(l.rates)}</td><td data-label="Estimated tokens">${esc(l.estimate_tokens)}</td><td data-label="Maximum tokens">${esc(l.max_tokens)}</td><td data-label="Estimate">${esc(l.estimate.text)}${l.estimate.note ? ` <span class="pu-note">(${esc(l.estimate.note)})</span>` : ""}</td><td data-label="Maximum">${esc(l.maximum.text)}</td></tr>`).join("");
  $("#pu-accept-label").textContent = `I accept a charge of up to ${max.text} for this run. I am charged only for what it uses, and the rest is released.`;
  const warn = $("#pu-quote-warn");
  warn.hidden = true;
  if (quote.sufficient === false) {
    warn.hidden = false;
    warn.textContent = quote.smaller_quote
      ? `This run could cost up to ${max.text}, more than the ${left.text} you have left this month. A smaller run without the shared editor fits: up to USD ${quote.smaller_quote.maximum.usd}. Or use the included calculation.`
      : `You have ${left.text} of AI allowance left this month, not enough for any hosted run. The included calculation still works and costs nothing.`;
  }
  $("#pu-requote").hidden = scenario !== "expired";
  $("#pu-smaller").hidden = !(quote.sufficient === false && quote.smaller_quote);
  if (quote.smaller_quote) $("#pu-smaller").textContent = `Use the smaller price (up to USD ${quote.smaller_quote.maximum.usd})`;
  updateAccept();
}
function currentAcceptance() {
  if (!billingExampleAvailable) return { can: false, reason: "not_payer" };
  if (quoteAccepted) return { can: false, reason: "already_accepted" };
  const decision = acceptanceState(quote, { ticked: $("#pu-accept-tick").checked, now });
  if (decision.reason === "quote_expired" || decision.reason === "insufficient_allowance") return decision;
  return $("#pu-hosted-opt-in").checked ? decision : { can: false, reason: "separate_opt_in_required" };
}
function updateAccept() {
  const st = currentAcceptance();
  const btn = $("#pu-accept");
  btn.setAttribute("aria-disabled", String(!st.can));
  $("#pu-accept-why").textContent = st.can ? "The run starts after you press the button. Nothing has been reserved yet." : reasonText(st.reason);
  $("#pu-hosted-opt-in").disabled = quoteAccepted || st.reason === "quote_expired" || st.reason === "insufficient_allowance";
  $("#pu-accept-tick").disabled = $("#pu-hosted-opt-in").disabled || !$("#pu-hosted-opt-in").checked;
}
$("#pu-hosted-opt-in").addEventListener("change", () => { $("#pu-accept-tick").checked = false; updateAccept(); });
$("#pu-accept-tick").addEventListener("change", updateAccept);
$("#pu-accept").addEventListener("click", () => {
  const st = currentAcceptance();
  if (!st.can) {
    say(reasonText(st.reason));
    const target = st.reason === "separate_opt_in_required" ? "#pu-hosted-opt-in" : st.reason === "not_confirmed" ? "#pu-accept-tick" : "#pu-accept";
    $(target).focus();
    return;
  }
  quoteAccepted = true;
  updateAccept();
  if (quote !== S.quote) {
    // Only the full run has a contract-produced receipt in this sample; never show another run's receipt.
    $("#pu-quote-status").textContent = `Accepted: up to ${moneyText(quote.maximum).text} would be held for this run. This sample has a receipt only for the full run (default state).`;
    say("Price accepted.");
    return;
  }
  const r = S.receipt;
  $("#pu-quote-status").textContent = `Accepted: up to ${moneyText(quote.maximum).text} was held, run ${S.hold.job_id}. The run finished: ${moneyText(r.billable_total).text} charged, ${moneyText(r.unused_hold).text} released.`;
  renderReceipt();
  $("#pu-rcpt-h").focus();
  say("Price accepted. Receipt shown.");
});
$("#pu-smaller").addEventListener("click", () => {
  // The smaller quote is its own price, produced by the contracts; it still needs its own explicit acceptance.
  quote = quote.smaller_quote;
  $("#pu-accept-tick").checked = false;
  renderQuote();
  $("#pu-quote-status").textContent = `Smaller price shown: up to USD ${quote.maximum.usd}, without the shared editor. Tick the box to accept it.`;
  const next = $("#pu-hosted-opt-in").checked ? "#pu-accept-tick" : "#pu-hosted-opt-in";
  $(next).focus();
  say("Smaller price shown. Not yet accepted.");
});
$("#pu-included").addEventListener("click", () => {
  $("#pu-quote-status").textContent = "Included calculation chosen: the deterministic result is used, with no model call and no charge.";
  say("Included calculation chosen. No charge.");
});
$("#pu-requote").addEventListener("click", () => {
  $("#pu-quote-status").textContent = "A new price would be calculated now. In this sample, return to the default state to see a current price.";
});

function renderReceipt() {
  const r = S.receipt;
  $("#pu-rcpt").hidden = false;
  $("#pu-rcpt-sum").innerHTML = [
    ["Charged", moneyText(r.billable_total).text], ["Released from the hold", moneyText(r.unused_hold).text],
    ["Accepted maximum", moneyText(r.quote_maximum).text], ["Price book used", r.final_price_version],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-rcpt-lines tbody").innerHTML = receiptRows(r).map((l) =>
    `<tr><th scope="row" data-label="Part">${esc(l.part)}</th><td data-label="Amount">${esc(l.amount.text)}${l.amount.note ? ` <span class="pu-note">(${esc(l.amount.note)})</span>` : ""}</td><td data-label="Note">${esc(l.note)}</td></tr>`).join("");
}

/* ---------------- statement ---------------- */
function unavailable(id, what) {
  $(id).innerHTML = `<p class="pr-warn">${esc(what)} could not be loaded. It is unknown, not zero. Limits keep their last confirmed settings.</p><button type="button" class="pr-btn" data-retry>Try again</button>`;
  $(id).querySelector("[data-retry]").addEventListener("click", () => say("Still unavailable in this sample state. Choose another state to continue."));
}
function renderStatement() {
  $("#pu-period").textContent = "December 2026";
  if (scenario === "unavailable") return unavailable("#pu-stm", "Your statement");
  const v = statementView(scenario === "viewer" ? S.viewer_statement : S.statement);
  if (!v.ok) { $("#pu-stm").innerHTML = `<p class="pr-muted">${esc(v.message)} You can still open and export the reports shared with you.</p>`; return; }
  $("#pu-stm").innerHTML =
    `<div class="pr-table-wrap"><table class="pr-table pu-cards" id="pu-stm-lines"><caption class="sr-only">Statement lines</caption><thead><tr><th scope="col">Line</th><th scope="col">Amount</th><th scope="col">Note</th></tr></thead><tbody>` +
    v.lines.map((l) => `<tr><th scope="row" data-label="Line">${esc(l.kind)}</th><td data-label="Amount">${esc(l.value)}</td><td data-label="Note">${esc(l.note)}</td></tr>`).join("") +
    `</tbody></table></div>` +
    `<dl class="pr-kv"><dt>Hosted AI this month, exact</dt><dd>${esc(v.total_exact)}</dd><dt>Rounded once, for the statement</dt><dd><span class="pu-big">${esc(v.total_rounded)}</span></dd></dl>` +
    `<p class="pr-warn">${esc(reasonText(S.collection))}</p>` +
    `<button type="button" class="pr-btn" id="pu-csv">Download statement as CSV</button>`;
  $("#pu-csv").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([S.statement_csv], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: "statement-2026-12-sample.csv" });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    say("Statement CSV downloaded. It was made in this browser.");
  });
}

/* ---------------- personal ceiling ---------------- */
function renderCeiling() {
  if (scenario === "unavailable") { $("#pu-ceil-form").hidden = true; return unavailable("#pu-ceil-sum", "Your ceiling and usage"); }
  if (scenario === "viewer") { $("#pu-ceil-form").hidden = true; $("#pu-ceil-sum").innerHTML = `<p class="pr-muted">${esc(reasonText("not_payer"))}</p>`; return; }
  const c = S.ceiling;
  $("#pu-ceil-sum").innerHTML = [
    ["Ceiling", moneyText({ usd: usdText(c.nano) }).text], ["Held or charged this month", moneyText({ usd: usdText(c.used) }).text],
    ["A new run of up to USD " + c.probe.max_usd, reasonText(c.probe.result)],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-ceil-input").value = usdText(c.nano);
}
function usdText(n) { const b = BigInt(n); const s = (b / 1_000_000_000n) + "." + (b % 1_000_000_000n).toString().padStart(9, "0"); return s.replace(/0+$/, "").replace(/\.$/, ".0"); }
$("#pu-ceil-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const r = parseCeiling($("#pu-ceil-input").value, S.ceiling.used);
  const msg = $("#pu-ceil-msg"), input = $("#pu-ceil-input");
  if (!r.ok) { msg.textContent = r.message; input.setAttribute("aria-invalid", "true"); input.focus(); return; }
  input.removeAttribute("aria-invalid");
  msg.textContent = `Ceiling set to USD ${r.usd} in this sample only. It applies to runs you accept from now on; runs already accepted are kept.${r.note ? " " + r.note : ""}`;
});

/* ---------------- recurring review ---------------- */
const rec = { status: scenario === "paused" ? "paused" : "active", paused_reason: scenario === "paused" ? S.recurring.paused_example.reason : null };
function renderRecurring() {
  const c = S.recurring.consent;
  $("#pu-rec-sum").innerHTML = [
    ["Schedule", `Every ${c.weekday} at ${c.local_time}, ${c.timezone}, until ${c.end_date}`],
    ["Models", c.models.map((m) => m.replace("@cf/openai/", "")).join(", ")],
    ["Maximum per review", `USD ${c.max_per_run}`],
    ["Separate monthly AI ceiling", `USD ${c.monthly_ceiling}`],
    ["Used this month", `USD ${S.recurring.ceiling_used}`],
    ["Next review", rec.status === "active" && S.recurring.next ? S.recurring.next.local : "None while not active"],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-rec-hist tbody").innerHTML = S.recurring.ticks.map((t) => {
    const ai = t.action === "reserved" ? "Ran within its maximum" : t.action === "ai_skipped" ? `Skipped: ${reasonText(t.reason)} Alerts and the draft continued.` : reasonText(t.reason);
    return `<tr><th scope="row" data-label="Week">${esc(t.period || t.at.slice(0, 10))}</th><td data-label="AI section">${esc(ai)}</td><td data-label="Charged">${t.action === "reserved" ? "Up to USD " + esc(c.max_per_run) : "USD 0 (not billable)"}</td></tr>`;
  }).join("");
  const status = $("#pu-rec-status");
  status.className = "pr-state pr-state--" + (rec.status === "active" ? "good" : rec.status === "paused" ? "warn" : "unknown");
  status.textContent = rec.status === "active" ? "Active" : rec.status === "paused" ? `Paused. ${reasonText(rec.paused_reason === "user" ? null : rec.paused_reason)}`.trim() : "Cancelled. No further reviews will run or be charged.";
  const label = { pause: "Pause", resume: "Resume", reconfirm: "Review and confirm again", cancel: "Cancel the weekly review" };
  $("#pu-rec-actions").innerHTML = recurringActions(rec.status, rec.paused_reason).map((a) => `<button type="button" class="pr-btn${a === "reconfirm" ? " pr-btn--primary" : ""}" data-act="${a}">${esc(label[a])}</button>`).join("");
}
$("#pu-rec-actions").addEventListener("click", (e) => {
  const a = e.target.closest("[data-act]")?.dataset.act;
  if (!a) return;
  if (a === "pause") { rec.status = "paused"; rec.paused_reason = "user"; done("Weekly review paused. Nothing runs or is charged while paused."); }
  else if (a === "resume") { rec.status = "active"; rec.paused_reason = null; done("Weekly review resumed."); }
  else if (a === "reconfirm") confirmDialog({
    title: "Confirm the weekly review again",
    body: `It was ${reasonText(rec.paused_reason).toLowerCase().replace(/\.$/, "")}. It will run every ${S.recurring.consent.weekday} at ${S.recurring.consent.local_time} for up to USD ${S.recurring.consent.max_per_run} a review, within a separate monthly AI ceiling of USD ${S.recurring.consent.monthly_ceiling}.`,
    ok: "Confirm and resume", then: () => { rec.status = "active"; rec.paused_reason = null; done("Confirmed again. Weekly review resumed."); },
  });
  else if (a === "cancel") confirmDialog({
    title: "Cancel the weekly review?",
    body: "No further reviews will run or be charged. Past reviews, drafts and their receipts stay available.",
    ok: "Cancel the weekly review", then: () => { rec.status = "canceled"; done("Weekly review cancelled."); },
  });
});
// After an action, focus moves to the first action still offered, or to the status when none is left.
function done(msg) {
  renderRecurring(); say(msg);
  const next = $("#pu-rec-actions button");
  if (next) next.focus(); else { $("#pu-rec-status").tabIndex = -1; $("#pu-rec-status").focus(); }
}

const dlg = $("#pu-dlg");
let onOk = null, opener = null;
function confirmDialog({ title, body, ok, then }) {
  opener = document.activeElement;
  $("#pu-dlg-h").textContent = title; $("#pu-dlg-body").textContent = body; $("#pu-dlg-ok").textContent = ok;
  onOk = then;
  dlg.showModal();
  $("#pu-dlg-cancel").focus();
}
$("#pu-dlg-ok").addEventListener("click", () => { dlg.close(); const f = onOk; onOk = null; f && f(); });
$("#pu-dlg-cancel").addEventListener("click", () => dlg.close());
dlg.addEventListener("close", () => { if (onOk) { onOk = null; opener?.focus?.(); } });

/* ---------------- state table ---------------- */
$("#pu-states tbody").innerHTML = STATE_TABLE.map((r) => `<tr><th scope="row" data-label="State">${esc(r.state)}</th><td data-label="Shown as">${esc(r.shown)}</td><td data-label="In totals">${esc(r.total)}</td></tr>`).join("");

renderStatement();
renderCeiling();
if (billingExampleAvailable) {
  renderQuote();
  renderRecurring();
} else {
  $("#pu-hosted").hidden = true;
  $("#pu-recurring").hidden = true;
}
