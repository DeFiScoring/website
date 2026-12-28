// assets/js/pro/usage-app.js
// ----------------------------------------------------------------------------
// Usage and AI costs screen (#856, #860, #861). Renders usage-view.js over the
// frozen contract output in usage-sample.js. Nothing here reserves, charges or
// sends anything: accepting a price shows the receipt the contracts produced
// for that acceptance. The sample state lives in the URL (?scenario=) so a
// reload or a shared link opens the same state. The pickers for that state and
// for the sample account are for reviewers and show with ?review=1.
// ----------------------------------------------------------------------------

import { USAGE_SAMPLE as S } from "./usage-sample.js";
import { rightsRows, quoteRows, acceptanceState, expiresIn, receiptRows, statementView, parseCeiling, recurringActions, reasonText, moneyText, usdOf, STATE_TABLE } from "./usage-view.js";
import { esc } from "./export.js";
import { dateText, isReview } from "./readable.js";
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
  revoked: "Billing grant withdrawn",
  paused: "Weekly review paused by a plan change",
  "review-price": "Weekly review paused after a price change",
  "review-denied": "Weekly review permission withdrawn",
  "review-evidence": "Weekly review missing billing evidence",
  loading: "Statement loading",
  unavailable: "Usage data unavailable",
};
const PAYERS = {
  north: { name: "Book North owner", books: { north: "Book North", archive: "Personal archive" } },
  studio: { name: "Studio payer", books: { studio: "Shared Studio book" } },
};
document.querySelectorAll("[data-review]").forEach((el) => { el.hidden = !isReview(); });
const sel = $("#pu-scenario");
sel.innerHTML = Object.entries(SCENARIOS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("");
const qs = new URLSearchParams(location.search);
const scenario = Object.hasOwn(SCENARIOS, qs.get("scenario")) ? qs.get("scenario") : "default";
const payerId = Object.hasOwn(PAYERS, qs.get("payer")) ? qs.get("payer") : "north";
const payer = PAYERS[payerId];
const bookId = Object.hasOwn(payer.books, qs.get("book")) ? qs.get("book") : Object.keys(payer.books)[0];
const access = scenario === "revoked" ? "revoked" : scenario === "viewer" || payerId === "studio" ? "viewer"
  : scenario === "unavailable" || scenario === "loading" ? scenario : bookId === "archive" ? "empty" : "ready";
const billingExampleAvailable = access === "ready";

function changeScope(values) {
  const url = new URL(location.href);
  for (const [name, value] of Object.entries(values)) {
    if (value === null) url.searchParams.delete(name);
    else url.searchParams.set(name, value);
  }
  url.hash = "";
  location.assign(url);
}

const payerSelect = $("#pu-payer"), bookSelect = $("#pu-book-choice");
payerSelect.innerHTML = Object.entries(PAYERS).map(([id, item]) => `<option value="${id}">${esc(item.name)}</option>`).join("");
bookSelect.innerHTML = Object.entries(payer.books).map(([id, text]) => `<option value="${id}">${esc(text)}</option>`).join("");
payerSelect.value = payerId;
bookSelect.value = bookId;
payerSelect.addEventListener("change", () => changeScope({ payer: payerSelect.value, book: null }));
bookSelect.addEventListener("change", () => changeScope({ book: bookSelect.value }));
sel.value = scenario;
sel.addEventListener("change", () => changeScope({ scenario: sel.value === "default" ? null : sel.value }));

const CLOCK = Date.parse(S.clock);
let quote = scenario === "tight" ? S.tight : scenario === "none" ? S.none : S.quote;
let quoteAccepted = false;
let editedCeiling = null;
const now = scenario === "expired" ? Date.parse(S.quote.expires_at) : CLOCK;

$("#pu-notice").textContent = "Usage sample with simulated data. No charges, payments or model calls.";
const role = access === "revoked" ? "billing grant withdrawn" : access === "viewer" ? "report viewer" : `payer: ${payer.name}`;
$("#pu-book").textContent = `${payer.books[bookId]} · ${role} · December 2026.`;
if (access === "revoked" || access === "viewer") {
  const message = $("#pu-scope-status");
  message.textContent = reasonText(access === "revoked" ? "grant_revoked" : "not_payer");
  message.hidden = false;
}
$("#pu-quote-link").hidden = !billingExampleAvailable;
$("#pu-history-link").hidden = !billingExampleAvailable && access !== "empty";
$("#pu-rec-link").hidden = !billingExampleAvailable;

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
  if (reports) reports.hidden = access === "viewer" || access === "revoked" || (!personal.allowed && kind !== "expired");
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
function allowance() {
  const left = BigInt(quote.remaining_allowance.nano);
  if (editedCeiling === null) return left;
  const unspent = editedCeiling > BigInt(S.ceiling.used) ? editedCeiling - BigInt(S.ceiling.used) : 0n;
  return unspent < left ? unspent : left;
}

function smallerOffer() {
  if (quote === S.smaller.quote || quote === S.tight.smaller_quote) return null;
  const candidate = quote.smaller_quote ?? (editedCeiling !== null && quote === S.quote ? S.smaller.quote : null);
  return candidate && BigInt(candidate.maximum.nano) <= allowance() ? candidate : null;
}

function renderQuote() {
  const est = moneyText(quote.estimate), max = moneyText(quote.maximum), left = `USD ${usdOf(allowance())}`;
  const smaller = smallerOffer();
  const blocked = quote.sufficient === false || BigInt(quote.maximum.nano) > allowance();
  const lines = quoteRows(quote);
  const modelRates = [...new Map(lines.map((line) => [line.model, line.rates]))];
  const totals = quote.lines.reduce((sum, line) => ({ in: sum.in + line.estimated_tokens.input, out: sum.out + line.estimated_tokens.output }), { in: 0, out: 0 });
  $("#pu-quote-sum").innerHTML = [
    ["Estimated cost", `${est.text}${est.note ? ` (${est.note})` : ""}`],
    ["Hard maximum", `<span class="pu-big">${esc(max.text)}</span>${max.note ? ` (${esc(max.note)})` : ""}`],
    ["Price valid for", esc(expiresIn(quote, now))],
    ["Expires", `<time datetime="${esc(quote.expires_at)}">${esc(dateText(quote.expires_at))}</time>`],
    ["AI allowance left this month", esc(left)],
    ["Estimated tokens", `${totals.in.toLocaleString("en-US")} in, ${totals.out.toLocaleString("en-US")} out`],
    ...modelRates.map(([model, rates]) => [model, esc(rates)]),
    ["Price book", esc(quote.rate_revision)],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("");
  $("#pu-quote-lines tbody").innerHTML = lines.map((l) =>
    `<tr><th scope="row" data-label="Task">${esc(l.task)}</th><td data-label="Model">${esc(l.model)}</td><td data-label="Rates">${esc(l.rates)}</td><td data-label="Estimated tokens">${esc(l.estimate_tokens)}</td><td data-label="Maximum tokens">${esc(l.max_tokens)}</td><td data-label="Estimate">${esc(l.estimate.text)}${l.estimate.note ? ` <span class="pu-note">(${esc(l.estimate.note)})</span>` : ""}</td><td data-label="Maximum">${esc(l.maximum.text)}</td></tr>`).join("");
  $("#pu-accept-label").textContent = `I accept a charge of up to ${max.text} for this run. I am charged only for what it uses, and the rest is released.`;
  const warn = $("#pu-quote-warn");
  warn.hidden = true;
  if (blocked) {
    warn.hidden = false;
    warn.textContent = smaller
      ? `This run could cost up to ${max.text}, more than the ${left} you have left this month. A smaller run without the shared editor fits: up to USD ${smaller.maximum.usd}. Or use the included calculation.`
      : `You have ${left} of AI allowance left this month. The included calculation still works and costs nothing.`;
  }
  $("#pu-requote").hidden = now < Date.parse(quote.expires_at);
  $("#pu-smaller").hidden = !blocked || !smaller;
  if (smaller) $("#pu-smaller").textContent = `Use the smaller price (up to USD ${smaller.maximum.usd})`;
  updateAccept();
}
function currentAcceptance() {
  if (!billingExampleAvailable) return { can: false, reason: "not_payer" };
  if (quoteAccepted) return { can: false, reason: "already_accepted" };
  if (BigInt(quote.maximum.nano) > allowance()) return { can: false, reason: "insufficient_allowance" };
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
  const selected = quote === S.smaller.quote ? S.smaller : quote === S.renewed.quote ? S.renewed : { receipt: S.receipt, job_id: S.hold.job_id };
  const r = selected.receipt;
  $("#pu-quote-status").textContent = `Sample accepted: up to ${moneyText(quote.maximum).text} was held, run ${selected.job_id}. The run finished: ${moneyText(r.billable_total).text} charged, ${moneyText(r.unused_hold).text} released.`;
  renderReceipt(r);
  $("#pu-rcpt").scrollIntoView({ block: "start" });
  $("#pu-rcpt-h").focus({ preventScroll: true });
  say("Price accepted. Receipt shown.");
});
$("#pu-smaller").addEventListener("click", () => {
  // The smaller quote is its own price, produced by the contracts; it still needs its own explicit acceptance.
  const smaller = smallerOffer();
  if (!smaller || quoteAccepted) return;
  quote = S.smaller.quote;
  $("#pu-accept-tick").checked = false;
  renderQuote();
  $("#pu-quote-status").textContent = `Smaller price shown: up to USD ${quote.maximum.usd}, without the shared editor. Tick the box to accept it.`;
  const next = $("#pu-hosted-opt-in").checked ? "#pu-accept-tick" : "#pu-hosted-opt-in";
  $(next).focus();
  say("Smaller price shown. Not yet accepted.");
});
$("#pu-included").addEventListener("click", () => {
  $("#pu-quote-status").textContent = "Included calculation chosen: the deterministic result is used, with no model call and no charge.";
  $("#pu-included-report").hidden = false;
  say("Included calculation chosen. No charge.");
});
$("#pu-requote").addEventListener("click", () => {
  if (quoteAccepted) return;
  quote = S.renewed.quote;
  $("#pu-accept-tick").checked = false;
  renderQuote();
  $("#pu-quote-status").textContent = "Fresh sample quote ready. Review its maximum and confirm it again.";
  $("#pu-quote-h").focus();
});

function renderReceipt(r) {
  const billed = moneyText(r.billable_total);
  $("#pu-rcpt").hidden = false;
  $("#pu-rcpt-sum").innerHTML = [
    ["Charged", `${billed.text}${billed.note ? ` (${billed.note})` : ""}`], ["Released from the hold", moneyText(r.unused_hold).text],
    ["Accepted maximum", moneyText(r.quote_maximum).text], ["Price book used", r.final_price_version],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-rcpt-lines tbody").innerHTML = receiptRows(r).map((l) =>
    `<tr><th scope="row" data-label="Part">${esc(l.part)}</th><td data-label="Input tokens">${esc(l.input)}</td><td data-label="Output tokens">${esc(l.output)}</td><td data-label="Billed">${esc(l.amount.text)}${l.amount.note ? ` <span class="pu-note">(${esc(l.amount.note)})</span>` : ""}</td><td data-label="Note">${esc(l.note)}</td></tr>`).join("");
}

/* ---------------- statement ---------------- */
function unavailable(id, what) {
  $(id).innerHTML = `<p class="pr-warn">${esc(what)} could not be loaded. Amounts are unknown, not zero.</p><button type="button" class="pr-btn" data-retry>Retry with sample data</button>`;
  $(id).querySelector("[data-retry]").addEventListener("click", () => changeScope({ scenario: "loading" }));
}
function renderStatement() {
  $("#pu-period").textContent = "December 2026";
  if (access === "unavailable") return unavailable("#pu-stm", "Your statement");
  if (access === "loading") {
    $("#pu-stm").innerHTML = '<p class="pr-muted" role="status">Loading the sample statement. Amounts are unavailable while it loads.</p><div class="pr-actions"><button class="pr-btn" id="pu-load-complete" type="button">Show sample statement</button><button class="pr-btn" id="pu-load-cancel" type="button">Cancel loading</button></div>';
    $("#pu-load-complete").addEventListener("click", () => changeScope({ scenario: null }));
    $("#pu-load-cancel").addEventListener("click", () => changeScope({ scenario: "unavailable" }));
    return;
  }
  if (access === "empty") { $("#pu-stm").textContent = "No statement for this book in December 2026."; return; }
  if (access === "revoked") { $("#pu-stm").textContent = reasonText("grant_revoked"); return; }
  const v = statementView(access === "viewer" ? S.viewer_statement : S.statement);
  if (!v.ok) { $("#pu-stm").innerHTML = `<p class="pr-muted">${esc(v.message)} You can still open and export the reports shared with you.</p>`; return; }
  $("#pu-stm").innerHTML =
    `<div class="pr-table-wrap"><table class="pr-table defi-cards" id="pu-stm-lines"><caption class="sr-only">Statement lines</caption><thead><tr><th scope="col">Line</th><th scope="col">Amount</th><th scope="col">Note</th></tr></thead><tbody>` +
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

function renderHistory() {
  const panel = $("#pu-history"), content = $("#pu-history-content");
  panel.hidden = false;
  if (access === "empty") { content.textContent = "No hosted AI runs in this book for December 2026."; return; }
  const state = { refunded: "Settled with reversal", settled: "Settled", released: "Canceled before dispatch", uncertain: "Pending reconciliation" };
  const rows = S.history.map((run) => {
    const amount = run.state === "uncertain" ? `USD ${usdOf(run.maximum)} held · pending reconciliation` : `USD ${usdOf(run.captured)} billed`;
    return `<tr><th scope="row">${esc(run.id)}</th><td data-label="Date (UTC)">${esc(dateText(run.at.slice(0, 10)))}</td><td data-label="Status">${esc(state[run.state] ?? run.state)}</td><td data-label="Amount">${esc(amount)}</td></tr>`;
  }).join("");
  content.innerHTML = `<div class="pr-table-wrap"><table class="pr-table defi-cards"><caption class="sr-only">Hosted AI runs in the selected book</caption><thead><tr><th scope="col">Run</th><th scope="col">Date (UTC)</th><th scope="col">Status</th><th scope="col">Amount</th></tr></thead><tbody>${rows}</tbody></table></div>
    <button class="pr-btn" type="button" id="pu-duplicate">Replay the sample request</button><p class="pr-muted" id="pu-duplicate-status" role="status"></p>`;
  $("#pu-duplicate").addEventListener("click", () => {
    if (S.duplicate_request.replay) $("#pu-duplicate-status").textContent = `The original run ${S.duplicate_request.job_id} was returned. No new run or charge.`;
  });
}

/* ---------------- personal ceiling ---------------- */
function renderCeiling() {
  $("#pu-ceil-form").hidden = !billingExampleAvailable;
  if (!billingExampleAvailable) {
    $("#pu-ceil-sum").textContent = access === "viewer" ? reasonText("not_payer") : access === "revoked" ? reasonText("grant_revoked") : "Ceiling details are unavailable for this selection.";
    return;
  }
  const c = S.ceiling;
  const limit = usdOf(editedCeiling ?? c.nano);
  $("#pu-ceil-sum").innerHTML = [
    ["Ceiling", `USD ${limit}`], ["Held or charged this month", `USD ${usdOf(c.used)}`],
    ["Payer limit", `USD ${usdOf(c.payer_limit)}`], ["Book limit", `USD ${usdOf(c.book_limit)}`],
    ...(editedCeiling === null ? [["A new run of up to USD " + c.probe.max_usd, reasonText(c.probe.result)]] : []),
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-ceil-input").value = limit;
}
$("#pu-ceil-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!billingExampleAvailable) return;
  const r = parseCeiling($("#pu-ceil-input").value, S.ceiling.used);
  const msg = $("#pu-ceil-msg"), input = $("#pu-ceil-input");
  if (!r.ok) { msg.textContent = r.message; input.setAttribute("aria-invalid", "true"); input.focus(); return; }
  input.removeAttribute("aria-invalid");
  editedCeiling = BigInt(r.nano);
  $("#pu-accept-tick").checked = false;
  renderCeiling();
  renderQuote();
  msg.textContent = `Ceiling set to USD ${r.usd} in this sample only. It applies to runs you accept from now on; runs already accepted are kept.${r.note ? " " + r.note : ""}`;
});

/* ---------------- recurring review ---------------- */
const reviewPause = {
  paused: S.recurring.paused_example.reason,
  "review-price": S.recurring.price_paused,
  "review-denied": S.recurring.permission_paused,
  "review-evidence": S.recurring.evidence_paused,
}[scenario] ?? null;
const rec = { status: reviewPause ? "paused" : "active", paused_reason: reviewPause, terms: S.recurring.consent };
function renderRecurring() {
  const c = rec.terms;
  const active = rec.status === "active";
  const next = S.recurring.next;
  const eligible = S.recurring.next_affordable;
  $("#pu-rec-sum").innerHTML = [
    ["Book and payer", `${c.book} · ${c.payer}`],
    ["Maximum per review", `USD ${c.max_per_run}`],
    ["Separate monthly AI ceiling", `USD ${c.monthly_ceiling}`],
    ["Held or billed this month", `USD ${S.recurring.ceiling_used}`],
    ["Next scheduled check", active && next ? next.local : "None while not active"],
    ["Next eligible review", active && eligible ? `${eligible.local} · subject to budget and access` : "None while not active"],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-rec-preview").innerHTML = [
    ["Recurrence", `Every ${c.weekday} at ${c.local_time} ${c.timezone}`],
    ["End date (local)", c.end_date],
    ["Scheduled occurrences in December", c.maximum_occurrences],
    ["Reviews at the full maximum that fit the ceiling", c.full_price_reviews],
    ["Models", c.models.map((m) => m.replace("@cf/openai/", "")).join(", ")],
    ["Allowed data", c.data_categories.join(", ")],
    ["Price book", c.rate_revision],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  $("#pu-rec-hist tbody").innerHTML = S.recurring.ticks.map((t) => {
    const ai = t.action === "reserved" ? "Hold reserved" : t.action === "ai_skipped" ? `Skipped: ${reasonText(t.reason)}${t.alerts === "continued" ? " Included alerts continued." : ""}` : reasonText(t.reason);
    const draft = t.draft && !t.draft.issued && !t.draft.sent ? "Unissued · unsent" : "Unavailable";
    return `<tr><th scope="row" data-label="Week">${esc(t.period || dateText(t.at.slice(0, 10)))}</th><td data-label="AI section">${esc(ai)}</td><td data-label="Amount">${t.action === "reserved" ? "USD " + esc(S.recurring.consent.max_per_run) + " held" : "USD 0 (not billable)"}</td><td data-label="Draft">${esc(draft)}</td></tr>`;
  }).join("");
  const status = $("#pu-rec-status");
  status.className = "pr-state pr-state--" + (rec.status === "active" ? "good" : rec.status === "paused" ? "warn" : "unknown");
  status.textContent = rec.status === "active" ? "Active" : rec.status === "paused"
    ? (rec.paused_reason === "user" ? "Paused by you." : reasonText(rec.paused_reason)) : "Cancelled. No further reviews will run or be charged.";
  const label = { pause: "Pause", resume: "Resume", reconfirm: "Review and confirm again", cancel: "Cancel the weekly review" };
  $("#pu-rec-actions").innerHTML = recurringActions(rec.status, rec.paused_reason).map((a) => `<button type="button" class="pr-btn${a === "reconfirm" ? " pr-btn--primary" : ""}" data-act="${a}">${esc(label[a])}</button>`).join("");
}
$("#pu-rec-actions").addEventListener("click", (e) => {
  const a = e.target.closest("[data-act]")?.dataset.act;
  if (!a) return;
  if (a === "pause") { rec.status = "paused"; rec.paused_reason = "user"; done("Weekly review paused. Nothing runs or is charged while paused."); }
  else if (a === "resume") { rec.status = "active"; rec.paused_reason = null; done("Weekly review resumed."); }
  else if (a === "reconfirm") {
    const changed = rec.paused_reason === "price_changed";
    const terms = changed ? { ...rec.terms, ...S.recurring.proposed } : rec.terms;
    confirmDialog({
      title: changed ? "Review the new weekly price" : "Confirm the weekly review again",
      body: `The ${terms.book} review will run every ${terms.weekday} at ${terms.local_time} ${terms.timezone} for up to USD ${terms.max_per_run} a review, within a separate monthly AI ceiling of USD ${terms.monthly_ceiling}. Payer: ${terms.payer}. It ends ${terms.end_date}. Models: ${terms.models.map((model) => model.replace("@cf/openai/", "")).join(", ")}. Data: ${terms.data_categories.join(", ")}. Price book ${terms.rate_revision}.`,
      ok: changed ? "Accept new limits and resume" : "Confirm and resume",
      then: () => { rec.terms = terms; rec.status = "active"; rec.paused_reason = null; done("Confirmed again. Weekly review resumed."); },
    });
  }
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
// "close" arrives late: if the dialog is open again by then, its new action stays.
dlg.addEventListener("close", () => { if (onOk && !dlg.open) { onOk = null; opener?.focus?.(); } });

/* ---------------- state table ---------------- */
$("#pu-states tbody").innerHTML = STATE_TABLE.map((r) => `<tr><th scope="row" data-label="State">${esc(r.state)}</th><td data-label="Shown as">${esc(r.shown)}</td><td data-label="In totals">${esc(r.total)}</td></tr>`).join("");

renderStatement();
renderCeiling();
if (billingExampleAvailable) {
  $("#pu-hosted").hidden = false;
  $("#pu-recurring").hidden = false;
  renderQuote();
  renderRecurring();
}
if (billingExampleAvailable || access === "empty") renderHistory();
