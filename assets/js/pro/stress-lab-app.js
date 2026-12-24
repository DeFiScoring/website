// assets/js/pro/stress-lab-app.js
// ----------------------------------------------------------------------------
// Stress lab screen (#231). Reads templates and the look-through, sends one
// run request, and prints the answer with stress-lab-view.js.
//   ?portfolio=prt_…  the portfolio to use; without it the page shows a sample
//   ?run=scn_…        opens a stored run (the page adds it after each run)
// No browser storage is written.
// ----------------------------------------------------------------------------

import { STRESS_SAMPLE as SAMPLE } from "./stress-lab-sample.js";
import { buildRequest, formHtml, holdingsOf, refusal, refusalHtml, resultHtml } from "./stress-lab-view.js";
import { esc } from "./export.js";

const $ = (s) => document.querySelector(s);
const out = $("#sl-result"), form = $("#sl-form"), err = $("#sl-err"), button = $("#sl-run"), pick = $("#sl-template"), live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
const query = new URLSearchParams(location.search);
const idOf = (key, re) => (re.test(query.get(key) || "") ? query.get(key) : null);
const portfolio = idOf("portfolio", /^prt_[A-Za-z0-9_-]{1,64}$/), storedRun = idOf("run", /^scn_[0-9a-f]{32}$/);
const base = (window.DEFI_API_BASE || "").replace(/\/$/, "");
let templates = [], labels = {}, assets = [], busy = false, latest = 0;

async function api(method, path, body) {
  try {
    const res = await fetch(base + "/api/v1" + path, { method, credentials: "include", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json().catch(() => null)) || {} };
  } catch { return { status: 0, body: {} }; }
}

const show = (html) => { out.removeAttribute("aria-busy"); out.innerHTML = html; };
const loading = (text) => { out.setAttribute("aria-busy", "true"); out.innerHTML = `<p data-state="loading">${esc(text)}</p>`; };
const showRun = (run, extra = {}) => show(resultHtml(run, { labels, portfolio, ...extra }));
function showSample(note) {
  show(`<p class="pr-muted" data-sample-note>${esc(note)}</p>` + resultHtml(SAMPLE.run, { labels: SAMPLE.labels, sample: true }));
}
function fail(message, field) {
  err.textContent = message;
  err.hidden = !message;
  form.querySelectorAll("[aria-invalid]").forEach((e) => e.removeAttribute("aria-invalid"));
  const el = field && document.getElementById(field);
  if (el) { el.setAttribute("aria-invalid", "true"); el.focus(); }
}
const current = () => templates.find((t) => `${t.id}@${t.version}` === pick.value);
function drawForm() {
  fail("");
  $("#sl-fields").innerHTML = formHtml(current(), assets);
}

async function run(event) {
  event.preventDefault();
  if (busy) return;
  const built = buildRequest(current(), portfolio, (id) => document.getElementById(id)?.value);
  if (!built.ok) return fail(built.message, built.field);
  fail("");
  busy = true;
  const mine = ++latest;
  button.setAttribute("aria-disabled", "true");
  loading("Running the scenario…");
  const r = await api("POST", "/scenarios/run", built.body);
  busy = false;
  button.removeAttribute("aria-disabled");
  if (mine !== latest) return;
  if ((r.status === 200 || r.status === 201) && r.body.run) {
    showRun(r.body.run, { input_run: r.body.input_run, already_stored: r.body.already_stored });
    query.set("run", r.body.run.run_id);
    history.replaceState(null, "", "?" + query);
    $("#sl-result-h").focus();
    return say("Scenario result ready.");
  }
  const no = refusal(r, labels);
  show(refusalHtml(no));
  if (no.state === "invalid") fail(no.detail, no.field); else $("#sl-result-h").focus();
  say(no.title);
}

async function start() {
  loading("Loading scenarios…");
  const t = await api("GET", "/scenarios/templates");
  if (t.status !== 200 || !t.body.templates?.length) {
    $("#sl-subject").textContent = "Scenario runs are not available right now. You can still read the sample.";
    return showSample("Invented holdings, for illustration.");
  }
  templates = t.body.templates;
  pick.innerHTML = templates.map((x) => `<option value="${esc(x.id)}@${esc(x.version)}">${esc(x.name)}</option>`).join("");
  pick.addEventListener("change", drawForm);
  if (!portfolio) {
    drawForm();
    form.hidden = false;
    form.addEventListener("submit", (e) => { e.preventDefault(); fail("Open one of your portfolios to run a scenario on it."); });
    $("#sl-subject").textContent = "No portfolio is selected. The settings below show what each scenario needs.";
    return showSample("Invented holdings, for illustration.");
  }
  const held = await api("GET", `/portfolios/${encodeURIComponent(portfolio)}/lookthrough`);
  if (held.status !== 200) {
    const no = refusal(held, labels);
    $("#sl-subject").textContent = no.title + ".";
    if (no.state !== "signed-out") return show(refusalHtml(no));
    show(refusalHtml(no) + `<p class="pr-muted" data-sample-note>Invented holdings, for illustration.</p>` + resultHtml(SAMPLE.run, { labels: SAMPLE.labels, sample: true }));
    return;
  }
  ({ labels, assets } = holdingsOf(held.body.data));
  const st = held.body.status;
  $("#sl-subject").textContent = st === "empty" ? "This portfolio has no holdings yet." : st === "unavailable" ? "This portfolio cannot be used in a scenario yet."
    : `Your portfolio, as of ${String(held.body.data.run?.as_of || held.body.meta?.as_of).slice(0, 16).replace("T", " ")} UTC.`;
  if (st === "empty") return show(`<p data-state="empty">There is nothing to run a scenario on.</p>`);
  if (st === "unavailable") return show(refusalHtml(refusal({ status: 422, body: { missing: [{ input: "lookthrough_run" }] } })));
  drawForm();
  form.hidden = false;
  form.addEventListener("submit", run);
  if (!storedRun) return show(`<p data-state="none">No scenario has been run on this page yet.</p>`);
  const mine = ++latest;
  const r = await api("GET", "/scenarios/runs/" + storedRun);
  if (mine !== latest) return;
  // A stored run belongs to one portfolio; never show it under another.
  if (r.status === 200 && r.body.run?.subject?.id === portfolio) showRun(r.body.run);
  else show(refusalHtml(refusal(r.status === 200 ? { status: 404 } : r, labels)));
}
start();
