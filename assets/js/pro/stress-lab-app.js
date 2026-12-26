// assets/js/pro/stress-lab-app.js
// ----------------------------------------------------------------------------
// Stress lab screen (#231). Reads templates and the look-through, sends one
// run request, and prints the answer with stress-lab-view.js.
//   ?portfolio=prt_…  the portfolio to use; without it the page asks for one,
//                     hides the settings and shows a sample
//   ?run=scn_…        opens a stored run (the page adds it after each run)
// No browser storage is written.
// ----------------------------------------------------------------------------

import { STRESS_SAMPLE as SAMPLE } from "./stress-lab-sample.js";
import { buildRequest, chooserHtml, formHtml, holdingsOf, refusal, refusalHtml, resultHtml } from "./stress-lab-view.js";
import { esc } from "./export.js";
import { dateText } from "./readable.js";

const $ = (s) => document.querySelector(s);
const out = $("#sl-result"), form = $("#sl-form"), err = $("#sl-err"), button = $("#sl-run"), pick = $("#sl-template"), live = $("#pro-live");
const say = (t) => { live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
const query = new URLSearchParams(location.search);
const idOf = (key, re) => (re.test(query.get(key) || "") ? query.get(key) : null);
const portfolio = idOf("portfolio", /^prt_[A-Za-z0-9_-]{1,64}$/), storedRun = idOf("run", /^scn_[0-9a-f]{32}$/);
const base = (window.DEFI_API_BASE || "").replace(/\/$/, "");
const choose = $("#sl-choose");
const signIn = "/account/?next=" + encodeURIComponent(location.pathname + location.search);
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
function showSample() {
  $("#sl-result-h").textContent = "Sample result";
  show(`<p class="pr-warn" data-sample-note>This is a sample. The holdings are invented and none of the figures are yours.</p>` + resultHtml(SAMPLE.run, { labels: SAMPLE.labels, sample: true }));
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
  // The run is about the open portfolio, so the list must not name another one.
  const listed = $("#sl-portfolio");
  if (listed?.value && listed.value !== portfolio) return fail(`Press ${choose.querySelector('[type="submit"]').textContent} first, or choose the open portfolio again.`, "sl-portfolio");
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
  const no = refusal(r, labels, current());
  show(refusalHtml(no));
  if (no.state === "invalid") fail(no.detail, no.field); else $("#sl-result-h").focus();
  say(no.title);
}

/** The portfolios to choose from. Its answer is the only thing that says "none", "sign in" or "not available". */
async function drawChooser() {
  choose.innerHTML = `<p data-state="loading">Loading your portfolios…</p>`;
  const r = await api("GET", "/portfolios");
  choose.innerHTML = chooserHtml(r, { chosen: portfolio, page: choose.dataset.page, signIn });
  choose.querySelector('[data-act="reread"]')?.addEventListener("click", async () => {
    const again = await drawChooser();
    say(again.status === 200 ? "Portfolios loaded." : "Your portfolios could not be read.");
    (choose.querySelector("select, a, button") || $("#sl-h")).focus();
  });
  return r;
}

async function start() {
  loading("Loading scenarios…");
  const t = await api("GET", "/scenarios/templates");
  if (t.status !== 200 || !t.body.templates?.length) {
    $("#sl-subject").textContent = "Scenario runs are not available right now. You can still read the sample.";
    return showSample();
  }
  templates = t.body.templates;
  pick.innerHTML = templates.map((x) => `<option value="${esc(x.id)}@${esc(x.version)}">${esc(x.name)}</option>`).join("");
  pick.addEventListener("change", drawForm);
  if (!portfolio) {
    showSample();
    const r = await drawChooser();
    if (r.status === 200 && r.body.portfolios?.length) $("#sl-subject").textContent = "The scenario settings appear once a portfolio is chosen.";
    return;
  }
  const [held, list] = await Promise.all([api("GET", `/portfolios/${encodeURIComponent(portfolio)}/lookthrough`), drawChooser()]);
  if (held.status !== 200) {
    const no = refusal(held, labels);
    if (no.state === "signed-out") {
      // The list may be switched off and answer "not available": the way in is still to sign in.
      choose.innerHTML = chooserHtml({ status: 401 }, { signIn });
      return showSample();
    }
    $("#sl-subject").textContent = no.title + ".";
    return show(refusalHtml(no));
  }
  const name = list.body.portfolios?.find?.((p) => p.portfolio_id === portfolio)?.name || "Your portfolio";
  ({ labels, assets } = holdingsOf(held.body.data));
  const st = held.body.status;
  $("#sl-subject").textContent = st === "empty" ? "This portfolio has no holdings yet." : st === "unavailable" ? "This portfolio cannot be used in a scenario yet."
    : `${name}, as of ${dateText(held.body.data.run?.as_of || held.body.meta?.as_of)}.`;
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
