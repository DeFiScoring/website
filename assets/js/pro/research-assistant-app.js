// assets/js/pro/research-assistant-app.js
// ----------------------------------------------------------------------------
// Research assistant screen (#806).
//   ?portfolio=prt_…  the portfolio to ask about; without it the page shows a sample
// The portfolio is read only after the person allows it. Permission and answers
// live in this page's memory: nothing is written to browser storage, and a
// reload asks again. No AI service is called.
// ----------------------------------------------------------------------------

import { ASSISTANT_SAMPLE as SAMPLE } from "./research-assistant-sample.js";
import { answerHtml, askable, DEFAULTS, matches, questionsHtml, requestFor, stateHtml } from "./research-assistant-view.js";
import { refusal } from "./stress-lab-view.js";
import { esc } from "./export.js";

const $ = (s) => document.querySelector(s);
const out = $("#ra-answer"), form = $("#ra-form"), consent = $("#ra-consent"), live = $("#pro-live"), status = $("#ra-status"), ask = $("#ra-ask"), stop = $("#ra-stop");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
const wanted = new URLSearchParams(location.search).get("portfolio") || "";
const portfolio = /^prt_[A-Za-z0-9_-]{1,64}$/.test(wanted) ? wanted : null;
const base = (window.DEFI_API_BASE || "").replace(/\/$/, "");
const UNREADABLE = -1;
let held = null, q = { ...DEFAULTS }, request = null;

async function api(method, path, body, signal) {
  try {
    const res = await fetch(base + "/api/v1" + path, { method, signal, cache: "no-store", credentials: "include", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    const data = await res.json().catch(() => null);
    // A good status with a body that cannot be read says nothing about the portfolio.
    return { status: res.ok && (data === null || typeof data !== "object") ? UNREADABLE : res.status, body: data || {} };
  } catch { return { status: 0, body: {} }; }
}

function show(html, words, focus = true) {
  out.removeAttribute("aria-busy");
  out.innerHTML = html;
  if (focus) $("#ra-answer-h").focus();
  if (words) say(words);
}
function loading(text) {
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
  if (off) return showOff();
  // Signed out, or the session now belongs to someone else: what was read is no longer this person's to see.
  if ([401, 403, 404].includes(r.status)) clear();
  if (r.status !== 200 && r.status !== 201) { const no = failed(r, "Try again"); return show(stateHtml(no), no.title); }
  // The server uses the newest look-through. If that is not the one read here, the gaps listed would be wrong.
  if (r.body.input_run?.run_id && r.body.input_run.run_id !== held.run_id) {
    return show(stateHtml({ state: "changed", title: "Your portfolio data was updated", detail: "No figure is shown, because it would not match what this page read. Withdraw permission, then allow it again to read the new data." }), "Your portfolio data was updated.");
  }
  if (!r.body.input_run?.run_id || !matches(r.body.run, asked, portfolio, held)) return show(stateHtml({ state: "error", title: "No answer could be made", detail: "The calculation returned does not match the question, so no figure is shown." }), "No answer could be made.");
  const html = answerHtml(r.body.run, held, asked, { detail: asked.detail, input_run: r.body.input_run, already_stored: r.body.already_stored });
  show(html, html.includes("data-answer=") ? "Answer ready." : "No answer could be made.");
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
    if (e.target.closest("[data-act=ask]")) { $("#ra-answer-h").focus(); answer(); } });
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
