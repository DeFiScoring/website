// assets/js/pro/research-assistant-app.js
// ----------------------------------------------------------------------------
// Research assistant screen (#806).
//   ?portfolio=prt_…  the portfolio to ask about; without it the page shows a sample
// The portfolio is read only after the person allows it. Permission and answers
// live in this page's memory: nothing is written to browser storage, and a
// reload asks again. No AI service is called.
// ----------------------------------------------------------------------------

import { ASSISTANT_SAMPLE as SAMPLE } from "./research-assistant-sample.js";
import { answerHtml, askable, DEFAULTS, explain, matches, questionsHtml, requestFor, reviewCopy, reviewsHtml, stateHtml } from "./research-assistant-view.js";
import { refusal } from "./stress-lab-view.js";
import { esc } from "./export.js";

const $ = (s) => document.querySelector(s);
const out = $("#ra-answer"), form = $("#ra-form"), consent = $("#ra-consent"), live = $("#pro-live"), status = $("#ra-status"), ask = $("#ra-ask"), stop = $("#ra-stop");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
const wanted = new URLSearchParams(location.search).get("portfolio") || "";
const portfolio = /^prt_[A-Za-z0-9_-]{1,64}$/.test(wanted) ? wanted : null;
const base = (window.DEFI_API_BASE || "").replace(/\/$/, "");
const UNREADABLE = -1;
let held = null, q = { ...DEFAULTS }, request = null, shown = null; // shown: the answer on the page, for the copy to check

async function api(method, path, body, signal) {
  try {
    const res = await fetch(base + "/api/v1" + path, { method, signal, cache: "no-store", credentials: "include", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    const data = await res.json().catch(() => null);
    // A good status with a body that cannot be read says nothing about the portfolio.
    return { status: res.ok && (data === null || typeof data !== "object") ? UNREADABLE : res.status, body: data || {} };
  } catch { return { status: 0, body: {} }; }
}

function show(html, words, focus = true) {
  shown = null;
  out.removeAttribute("aria-busy");
  out.innerHTML = html;
  if (focus) $("#ra-answer-h").focus();
  if (words) say(words);
}
function loading(text) {
  shown = null;
  out.setAttribute("aria-busy", "true");
  out.innerHTML = `<div data-state="loading"><p>${esc(text)}</p><p class="pr-muted">No figure is shown while this loads.</p></div>`;
}
const failed = (r, retry) => {
  const no = r.status === 0 ? { state: "offline", title: "Not answered", detail: "The page could not reach DeFi Scoring. Check your connection, then try again." }
    : r.status === UNREADABLE ? { state: "error", title: "No answer could be made", detail: "The reply could not be read. Try again." }
    : r.status === 413 ? { state: "too-many", title: "Too many assets to ask about at once", detail: "Choose one holding instead of every holding." }
    : { ...refusal(r, held?.labels), ...(r.status === 401 ? { title: "Sign in to ask about your own portfolio" } : r.status === 402 ? { title: "Your plan does not include this", detail: "Asking about your own portfolio needs Pro or higher." } : {}) };
  if (no.state === "error") no.title = "No answer could be made";
  return { ...no, retry: retry && [UNREADABLE, 0, 429, 500, 502, 503, 504].includes(r.status) && no.state !== "quota" ? retry : null };
};
function begin() {
  request?.abort();
  request = new AbortController();
  return request;
}
const running = (on) => { for (const b of [ask, $("#ra-skip")]) b.setAttribute("aria-disabled", String(on)); stop.hidden = !on; };
const showConsent = (on) => { consent.hidden = on; form.hidden = !on; $("#ra-withdraw-box").hidden = !on; };

// A switched-off service also answers 404. The public template list tells the two apart.
const switchedOff = async (r, signal) => r.status === 404 && (await api("GET", "/scenarios/templates", null, signal)).status !== 200;
const showOff = () => show(stateHtml({ state: "unavailable", title: "Answers are not available right now", detail: "The service behind this page is switched off or not responding." }), "Answers are not available right now.");

/** Forget the portfolio, the questions and the answer, and go back to asking for permission. */
function clear(text = "") {
  request?.abort();
  request = null;
  held = null;
  q = { ...DEFAULTS };
  running(false);
  $("#ra-allow").removeAttribute("aria-disabled");
  $("#ra-questions").innerHTML = "";
  showConsent(false);
  status.textContent = text;
  show(`<p data-state="none">No question asked yet.</p>`, null, false);
}

/* ---------- permission ---------- */

async function allow() {
  const mine = begin();
  $("#ra-allow").setAttribute("aria-disabled", "true");
  loading("Reading your portfolio…");
  const r = await api("GET", `/portfolios/${encodeURIComponent(portfolio)}/lookthrough`, null, mine.signal);
  $("#ra-allow").removeAttribute("aria-disabled");
  if (mine !== request) return;
  const off = await switchedOff(r, mine.signal);
  if (mine !== request) return;
  if (off) return showOff();
  if (r.status !== 200) { const no = failed(r); return show(stateHtml(no), no.title); }
  const got = askable(r.body.data);
  const outdated = { state: "insufficient", title: "Not enough evidence to answer", detail: "Your holdings changed after the stored values were made, so there is nothing to answer from yet." };
  if (r.body.status === "empty" && r.body.data?.run?.positions_changed_since) return show(stateHtml(outdated), outdated.title + ".");
  if (r.body.status === "empty") return show(stateHtml({ state: "empty", title: "This portfolio has no holdings yet", detail: "There is nothing to ask about." }), "This portfolio has no holdings yet.");
  if (r.body.status === "unavailable" || !got.assets.length) {
    return show(stateHtml({ state: "insufficient", title: "Not enough evidence to answer", detail: "No holding in this portfolio has a stored value, so no figure can be shown." }), "Not enough evidence to answer.");
  }
  held = got;
  if (q.asset !== "all" && !held.assets.some((a) => a.id === q.asset)) q.asset = "all";
  $("#ra-questions").innerHTML = questionsHtml(q, held);
  showConsent(true);
  status.textContent = "You allowed this page to read this portfolio.";
  show(`<p data-state="none">No question asked yet.</p>`, "Questions ready.", false);
  $("#ra-form-h").focus();
}

function withdraw() {
  clear("Permission withdrawn. The portfolio data and the answer were cleared from this page. Calculations already stored stay in your account.");
  status.focus();
}

/* ---------- asking ---------- */

function read() {
  const picked = (name) => form.querySelector(`input[name="${name}"]:checked`)?.value ?? DEFAULTS[name];
  q = { fall: picked("fall"), detail: picked("detail"), asset: $("#ra-asset").value };
}

async function answer(event) {
  event?.preventDefault();
  if (!held || ask.getAttribute("aria-disabled") === "true") return;
  read();
  const mine = begin(), asked = { ...q };
  running(true);
  loading("Working out the answer…");
  say("Working out the answer.");
  const r = await api("POST", "/scenarios/run", requestFor(asked, portfolio, held), mine.signal);
  const off = await switchedOff(r, mine.signal);
  if (mine !== request) return;
  running(false);
  // Signed out, or the session now belongs to someone else: what was read is no longer this person's to see.
  // 402 comes before the owner check, so it can be another person's plan. This runs before anything is shown.
  if ([401, 402, 403, 404].includes(r.status)) clear();
  if (off) return showOff();
  if (r.status !== 200 && r.status !== 201) { const no = failed(r, "Try again"); return show(stateHtml(no), no.title); }
  // The server uses the newest look-through. If that is not the one read here, the gaps listed would be wrong.
  if (r.body.input_run?.run_id && r.body.input_run.run_id !== held.run_id) {
    return show(stateHtml({ state: "changed", title: "Your portfolio data was updated", detail: "No figure is shown, because it would not match what this page read. Withdraw permission, then allow it again to read the new data." }), "Your portfolio data was updated.");
  }
  if (!r.body.input_run?.run_id || !matches(r.body.run, asked, portfolio, held)) return show(stateHtml({ state: "error", title: "No answer could be made", detail: "The calculation returned does not match the question, so no figure is shown." }), "No answer could be made.");
  // A decision by a person counts before anything is shown. A 404 means reviews are not offered.
  running(true);
  const seen = await reviews(r.body.run.run_id, mine.signal);
  if (mine !== request) return;
  running(false);
  if ([401, 403].includes(seen.status)) { clear(); const no = failed(seen); return show(stateHtml(no), no.title); }
  if (seen.status !== 200 && seen.status !== 404) return show(stateHtml({ state: "error", title: "No answer could be made", detail: "The page could not check whether a reviewer has withdrawn this answer, so no figure is shown.", retry: "Try again" }), "No answer could be made.");
  const opts = { reviews: seen.list, accepting: seen.accepting, detail: asked.detail, input_run: r.body.input_run, already_stored: r.body.already_stored }, html = answerHtml(r.body.run, held, asked, opts);
  const ready = html.includes("data-answer=");
  show(html, ready ? "Answer ready." : "No answer could be made.");
  if (ready) shown = [r.body.run, held, asked, opts];
}

/* ---------- a check by a person ---------- */

/** The member's requests for one run. list is null when there is nothing to show; accepting: a new one can be sent. */
async function reviews(run, signal) {
  const r = await api("GET", `/answer-challenges?run=${encodeURIComponent(run)}`, null, signal);
  return { ...r, list: r.status === 200 ? r.body.challenges : null, accepting: r.status === 200 && r.body.accepting !== false };
}

const SEND = { 409: "This request changed meanwhile, or the answer no longer passes its check. Ask the question again.", 429: "You have reached the limit of open requests. Take one back, or try again tomorrow." };

/** Sends or takes back one request, then shows the list again. Nothing is sent without the box ticked. */
async function review(act, id) {
  const now = shown, box = $("#ra-send-status") || $("#ra-copy-status"), signal = request?.signal;
  if (!now) return;
  if (act === "send" && !$("#ra-share").checked) { box.textContent = "Tick the box to agree first. Nothing was sent."; return $("#ra-share").focus(); }
  const [run, holdings, , opts] = now;
  const r = act === "send" ? await api("POST", "/answer-challenges", { run_id: run.run_id, statement_id: $("#ra-dispute").value || null, note: $("#ra-note").value, share: true }, signal)
    : await api("POST", `/answer-challenges/${encodeURIComponent(id)}/withdraw`, {}, signal);
  if (shown !== now) return;
  if (r.status === 401) { clear(); const no = failed(r); return show(stateHtml(no), no.title); }
  const list = [200, 201].includes(r.status) ? await reviews(run.run_id, signal) : null;
  if (shown !== now) return;
  const words = !list ? (SEND[r.status] || (act === "send" ? "It could not be confirmed that this was sent. Try again; the same request is not sent twice." : "It could not be taken back. Try again."))
    : act !== "send" ? "Taken back. The copy sent for review was erased." : r.body.already_sent ? "You had already sent this. Its state is above." : "Sent. The result will be shown with this answer when you ask the same question again.";
  if (list?.list) { opts.reviews = list.list; $("#ra-reviews").innerHTML = reviewsHtml(list.list, explain(run, holdings).claims); }
  if (list && act === "send") $("#ra-share").checked = false;
  const open = $("[data-challenge]");
  if (!open.open) open.open = true;
  box.textContent = words;
  if (act !== "send") $("#ra-dispute").focus(); // the pressed button is gone
}

function cancel() {
  begin().abort();
  request = null;
  running(false);
  show(stateHtml({ state: "stopped", title: "Stopped", detail: "No answer is shown. The calculation may already be stored; asking the same question again then does not use your daily limit twice.", retry: "Ask again" }), "Stopped.");
}

function skip() {
  q = { ...DEFAULTS };
  $("#ra-questions").innerHTML = questionsHtml(q, held);
  answer();
}

/** Saves the answer as a text file on this device. The browser does not tell the page whether it was kept. */
function copy() {
  const text = shown && reviewCopy(...shown, { claim: $("#ra-dispute").value, note: $("#ra-note").value }), box = $("#ra-copy-status");
  if (!text) return;
  try {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `defiscoring-answer-to-check-${shown[0].as_of.slice(0, 10)}.txt` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    box.textContent = "Download requested. Check your browser downloads to confirm it was saved. Nothing was sent.";
  } catch { box.textContent = "The download did not start. Nothing was sent. The answer above stays as it is."; }
}

/* ---------- start ---------- */

if (!portfolio) {
  $("#ra-subject").textContent = "This link shows only a sample. To ask about your own portfolio, open its exposure page and use the link to this assistant there.";
  consent.hidden = true;
  show(answerHtml(SAMPLE.run, SAMPLE.held, SAMPLE.question, { sample: true, detail: "steps" }), null, false);
} else {
  $("#ra-subject").textContent = "Nothing has been read yet.";
  show(`<p data-state="none">No question asked yet.</p>`, null, false);
  $("#ra-allow").addEventListener("click", (e) => { if (e.currentTarget.getAttribute("aria-disabled") !== "true") { status.textContent = ""; $("#ra-subject").textContent = ""; allow(); } });
  $("#ra-withdraw").addEventListener("click", withdraw);
  $("#ra-skip").addEventListener("click", () => { if (ask.getAttribute("aria-disabled") !== "true") skip(); });
  stop.addEventListener("click", cancel);
  form.addEventListener("submit", answer);
  out.addEventListener("click", (e) => { // The button is replaced while loading: move focus first, so it is not lost.
    if (e.target.closest("[data-act=ask]")) { $("#ra-answer-h").focus(); answer(); }
    else if (e.target.closest("[data-act=copy]")) copy();
    else if (e.target.closest("[data-act=send]")) review("send");
    else if (e.target.closest("[data-act=take-back]")) review("take-back", e.target.closest("[data-act=take-back]").dataset.id); });
  // Permission ends when the page is left. Clearing here also empties the copy the browser keeps for Back.
  window.addEventListener("pagehide", () => clear());
  let user = null;
  // auth.js is placed after this script, so it exists only once the document has loaded.
  document.addEventListener("DOMContentLoaded", () => window.DefiAuth?.subscribe((s) => {
    const id = s.user?.id ?? s.user?.primary_wallet ?? null;
    if (user && id !== user) clear("You signed out or changed account, so this page was cleared.");
    user = id;
  }));
}
