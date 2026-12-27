// assets/js/pro/analysis-app.js
// ----------------------------------------------------------------------------
// Analysis screen (#865). The included calculation is the price scenario of the
// stress lab on an own portfolio, or the frozen sample. Hosted specialists are
// not offered: this page has no code that can quote, start or charge one.
//   ?from=portfolio|position|event|flow|report   where the reader came from
//   ?portfolio=prt_…  the portfolio to use; without it the page shows the sample
//   ?run=scn_…        opens a stored run (the page adds it after each run)
// No browser storage is written.
// ----------------------------------------------------------------------------

import { ANALYSIS_SAMPLE as SAMPLE } from "./analysis-sample.js";
import { mountAnalysisStudio } from "./analysis-studio.js";
import { figure, holdingsOf, metricLabel, rangeText, refusal } from "./stress-lab-view.js";

/** Where each entry returns to, and which sample stands behind it. */
export const ENTRY = Object.freeze({
  portfolio: { sample: "book", back: "/dashboard/portfolios/", label: "portfolios" },
  position: { sample: "position", back: "/dashboard/portfolio/", label: "positions" },
  event: { sample: "event", back: "/dashboard/inbox/", label: "inbox" },
  flow: { sample: "flow", back: "/dashboard/flows/", label: "flows" },
  report: { sample: "report", back: "/dashboard/reports/", label: "reports" },
});
const HORIZON = "7";
const pct = (shock) => (Number(shock.slice(1)) / 100).toFixed(2);

/** What the shock can be put on: every held asset with a price, or one of them. The words say that pegged assets are in. */
export function choicesOf(assets) {
  const priced = assets.filter((a) => a.priced);
  if (!priced.length) return [];
  return [...(priced.length > 1 ? [{ key: "all", text: "Everything here that has a price falls, stablecoins too", ids: priced.map((a) => a.id) }] : []), ...priced.map((a) => ({ key: a.id, text: `${a.label} falls`, ids: [a.id] }))];
}
/** The one request the included choice can send for an own portfolio. */
export const runBody = (portfolio, shock, ids) => ({ template_id: "price_shock", template_version: 1, subject: { type: "portfolio", id: portfolio }, horizon: HORIZON, parameters: { direction: "down", magnitude: pct(shock), asset_ids: ids } });

/** A stored run as the studio shows it. A figure that is missing keeps its reason and is never 0. */
export function runResult(run, { input_run, full, labels = {} } = {}) {
  const named = (run.assumptions?.find((a) => a.key === "asset_ids")?.value || []).map((id) => (Object.hasOwn(labels, id) ? labels[id] : id)).join(", ");
  const move = run.assumptions?.find((a) => a.key === "magnitude")?.value;
  const left = run.excluded?.length ? ` ${run.excluded.length} holding(s) are left out because they have no usable value.` : "";
  const old = input_run?.positions_changed_since === true ? " Your holdings or prices changed after this snapshot." : "";
  const none = run.status === "not_applicable" ? " Nothing in this portfolio is affected." : "";
  return {
    summary: `${named || "The named assets"}: price down ${figure(move, "fraction of value")}, ${run.horizon.value} ${run.horizon.unit}. Holdings as of ${String(run.as_of).slice(0, 16).replace("T", " ")} UTC.${none}${left}${old} ${run.disclaimer}`,
    exposures: run.results.map((r) => ({ name: metricLabel(r.metric), detail: r.value == null ? r.reason || "No reason was given" : rangeText(r), value: r.value == null ? "Unknown" : figure(r.value, r.unit), status: r.value == null ? "Not assessed" : "" })),
    ...(full && { link: full }),
  };
}
export function refusalResult(answer, labels) {
  const no = refusal(answer, labels);
  return { unavailable: true, summary: [`${no.title}. ${no.detail}`, no.missing?.join(", ")].filter(Boolean).join(" "), exposures: [], ...(no.link && { link: { href: no.link.href, text: no.link.label } }) };
}

/** What the studio may do on this page. It has no quote, start, cancel or pin. */
export function productService({ entry, portfolio, api, labels = {}, choices = [], name, cutoff, first = null, full = () => null, leave, remember = () => {} }) {
  const from = ENTRY[entry], sample = SAMPLE.results[from.sample];
  let asOf = cutoff;
  const none = () => ({ ok: false, state: "unavailable" });
  return {
    viewer: () => ({ role: "member", canPay: false, hostedOffered: false, heading: "h2", title: "Portfolio analysis",
      ...(portfolio && { questions: choices.length ? choices.map((c) => [c.key, c.text]) : [["none", "No asset with a price"]], shocks: [["-10", "−10%"], ["-15", "−15%"], ["-20", "−20%"]] }) }),
    scope: () => (portfolio ? { book: name, revision: asOf ? "Latest stored snapshot" : "No stored snapshot", revision_id: portfolio, cutoff: asOf || "Unknown", disclosed: [] }
      : { book: SAMPLE.entries.book + " (sample)", revision: "Sample", revision_id: "sample", cutoff: SAMPLE.cutoff, disclosed: [] }),
    scopeAfterIncluded: true,
    entryLabels: () => ({ entryLabel: from.label, entryTitle: portfolio ? undefined : SAMPLE.entries[from.sample] }),
    connectedFields: () => ["Ratings and their evidence IDs", "Loan health and coverage", "Dated scenario results"],
    defaultQuestion: () => (portfolio ? choices[0]?.key ?? "none" : { flow: "flows", event: "sources" }[from.sample] ?? "stress"),
    baseline: (_, question) => (portfolio ? first : question === "stress" ? sample["stress/0"] : sample[question]),
    async included(_, { question, shock }) {
      if (!portfolio) return question === "stress" ? sample["stress/" + shock] : sample[question];
      const chosen = choices.find((c) => c.key === question);
      if (!chosen) return { unavailable: true, summary: "This portfolio has no stored snapshot with a priced asset, so nothing was calculated.", exposures: [] };
      const r = await api("POST", "/scenarios/run", runBody(portfolio, shock, chosen.ids));
      if (!((r.status === 200 || r.status === 201) && r.body.run)) return refusalResult(r, labels);
      asOf = r.body.run.as_of;
      remember(r.body.run.run_id);
      return runResult(r.body.run, { input_run: r.body.input_run, labels, full: full(r.body.run.run_id) });
    },
    resume: () => undefined, pinned: () => [], quote: none, start: none, status: none, cancel: none, refresh: none, pin: () => ({ ok: false }),
    leave: () => leave(from.back + (portfolio && entry === "portfolio" ? "?portfolio=" + encodeURIComponent(portfolio) : "")),
  };
}

const root = typeof document === "undefined" ? null : document.getElementById("an-root");
if (root) {
  const query = new URLSearchParams(location.search), note = document.getElementById("an-note");
  const idOf = (key, re) => (re.test(query.get(key) || "") ? query.get(key) : null);
  let portfolio = idOf("portfolio", /^prt_[A-Za-z0-9_-]{1,64}$/);
  const stored = idOf("run", /^scn_[0-9a-f]{32}$/), entry = Object.hasOwn(ENTRY, query.get("from") || "") ? query.get("from") : "portfolio";
  const base = (window.DEFI_API_BASE || "").replace(/\/$/, "");
  const api = async (method, path, body) => {
    try {
      const res = await fetch(base + "/api/v1" + path, { method, credentials: "include", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: (await res.json().catch(() => null)) || {} };
    } catch { return { status: 0, body: {} }; }
  };
  const lab = root.dataset.stressLab === "true";
  const full = (id) => (lab ? { href: `/dashboard/stress-lab/?portfolio=${encodeURIComponent(portfolio)}&run=${id}`, text: "Open every assumption and holding" } : null);
  let labels = {}, choices = [], cutoff = null, first = null, say = "This is a sample with invented holdings. Open Analysis from one of your portfolios to use your own.";
  if (portfolio) {
    const held = await api("GET", `/portfolios/${encodeURIComponent(portfolio)}/lookthrough`);
    if (held.status === 200) {
      const holdings = holdingsOf(held.body.data);
      ({ labels } = holdings);
      choices = choicesOf(holdings.assets);
      cutoff = held.body.data?.run?.as_of || held.body.meta?.as_of || null;
      say = "";
      const r = stored && await api("GET", "/scenarios/runs/" + stored);
      // A stored run belongs to one portfolio; never show it under another.
      if (r && r.status === 200 && r.body.run?.subject?.id === portfolio && r.body.run.template?.id === "price_shock") {
        cutoff = r.body.run.as_of;
        first = runResult(r.body.run, { labels, full: full(stored) });
      }
    } else {
      const no = refusal(held);
      say = `${no.title}. The figures below are a sample with invented holdings.`;
      portfolio = null;
    }
  }
  note.textContent = say;
  note.hidden = !say;
  root.removeAttribute("aria-busy");
  mountAnalysisStudio(root, productService({ entry, portfolio, api, labels, choices, name: "Your portfolio", cutoff, first, full, leave: (url) => location.assign(url),
    remember: (id) => { query.set("run", id); history.replaceState(null, "", "?" + query); } }), { entry, status: document.getElementById("an-status") });
}
