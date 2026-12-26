// #128 — the six RWA research modules show no issuer, score, grade, tier or
// metric they have no dated research record for.
//
// Before: with no issuer set, five modules rendered a hard-coded issuer and
// scores of 797–850; an unknown issuer got a generic FALLBACK profile scored
// as observed ("300 · D · High Risk", "Oracle incidents (7-day) 49"); and the
// curated tables carried no date or source per record. Inputs here are
// synthetic and describe no real issuer.
//
// A page with no usable record says so once, for the whole page, and offers no
// chooser: 60 of 60 choices used to end in "Not scored" under a banner that
// printed a review date.
import fs from "node:fs";
import vm from "node:vm";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const HELPER = read("assets/js/rwa-research-record.js");
const SNAP = read("assets/js/rwa-report-snapshot.js");
const GRADES = read("assets/js/rwa-grade-bands.js");   // #523: shared grade/tier table
const STATE = read("assets/js/state.js");               // the shared state block the page-level answer uses
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 300)));
}

const MODULES = [
  { file: "issuer-due-diligence", api: "DefiIssuerDD",            key: "issuerDueDiligence",  el: "issuer-diligence-container" },
  { file: "custody-por",          api: "DefiCustodyPoR",          key: "custodyPor",          el: "custody-por-container" },
  { file: "legal-compliance",     api: "DefiLegalCompliance",     key: "legalCompliance",     el: "legal-compliance-container" },
  { file: "liquidity-redemption", api: "DefiLiquidityRedemption", key: "liquidityRedemption", el: "liquidity-redemption-container" },
  { file: "oracle-integrity",     api: "DefiOracleIntegrity",     key: "oracleIntegrity",     el: "oracle-integrity-container" },
  { file: "yield-risk-adjusted",  api: "DefiYieldRiskAdjusted",   key: "yieldRiskAdjusted",   el: "yield-risk-adjusted-container" },
];
const TIER_RE = /Low Risk|Moderate Risk|Elevated Risk|High Risk/;
const SCORE_RE = />\s*[3-8]\d\d\s*</;
// Text that reads as a measurement (from the issue's reproduction).
const METRIC_RE = /\d+\s*ms\b|\d+(\.\d+)?%|incidents|drawdown|correlation|No registration found|Compliance Grade/i;

function load(m, { activeIssuer = null } = {}) {
  const els = {};
  const el = (id) => (els[id] = els[id] || { innerHTML: "", addEventListener() {}, querySelector: () => null });
  const listeners = {};
  const banner = [];   // what the module tells the provenance banner: [page, usable records]
  const window = {
    console: { warn() {}, log() {} },
    document: { readyState: "complete", getElementById: (id) => el(id), addEventListener() {} },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    dispatchEvent(e) { (listeners[e.type] || []).forEach((fn) => fn(e)); return true; },
    DefiRWAScore: { activeIssuer },
    DefiRwaProvenance: { setUsableRecords: (page, n) => banner.push([page, n]) },
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, isNaN, isFinite, parseInt,
  };
  window.window = window;
  vm.runInNewContext(GRADES, window);
  vm.runInNewContext(SNAP, window);
  vm.runInNewContext(STATE, window);
  vm.runInNewContext(HELPER, window);
  vm.runInNewContext(read(`assets/js/${m.file}.js`), window);
  const api = window[m.api];
  return {
    window, api, banner,
    html: () => els[m.el].innerHTML,
    published: () => window.DefiRwaReport.snapshot({ wallet: "0x" + "a".repeat(40) }).modules[m.key],
    emit: (issuer) => window.dispatchEvent({ type: "defi:rwa:issuer", detail: { issuer } }),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const esc = (t) => t.replace(/&/g, "&amp;");
const options = (h) => [...h.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)<\/option>/g)].map((o) => ({ value: o[1], attrs: o[2], text: o[3] }));
const usableOnPage = {};   // records published per page, as shipped
const tracked = {};        // issuers in each page's table
const dated = (base, extra) => Object.assign({}, base, { as_of: "2026-10-01", review_by: "2027-10-01",
  source: "fixture://research/record" }, extra || {});

for (const m of MODULES) {
  const src = read(`assets/js/${m.file}.js`);
  check(`${m.file}: no FALLBACK profile, no __fallback__, no default issuer in source`,
    !/FALLBACK|__fallback__|\|\|\s*"BlackRock \/ Securitize"/.test(src));

  // As shipped: no record has a date and a source, so the page says it once.
  {
    const t = load(m);
    await t.api.render(); await tick();
    const names = Object.keys(t.api.records);
    tracked[m.file] = names.length;
    const pageLevel = (h) => /No issuer has a dated research record yet/.test(h) && /being reviewed/.test(h) &&
      !/data-rwa-issuer-select|<select|Not scored|No issuer selected/.test(h) &&
      !SCORE_RE.test(h) && !TIER_RE.test(h) && !METRIC_RE.test(h) && !/Issuer:/.test(h);
    const h = t.html();
    check(`${m.file}: nothing published → one answer for the page, no chooser, score, grade, tier or metric`, pageLevel(h), h.slice(0, 500));
    check(`${m.file}: nothing published → every tracked issuer is named`, names.length > 0 &&
      names.every((n) => h.includes(`<li class="defi-chip">${esc(n)}</li>`)), names);
    usableOnPage[m.file] = (t.banner[t.banner.length - 1] || [])[1];
    check(`${m.file}: nothing published → the banner of this page is told 0 records`, t.banner.length > 0 &&
      t.banner.every(([page, n]) => page === m.file && n === 0), t.banner);
    const p = t.published();
    check(`${m.file}: no issuer → exports insufficient, issuer_unassigned`, p.status === "insufficient" && p.value === null &&
      p.reason === "issuer_unassigned" && t.api.result().issuer_id === null, p);
    const wrong = [];
    for (const n of [...names, "Fixture Unknown Fund"]) {
      await t.api.setIssuer(n); await tick();
      const want = n === "Fixture Unknown Fund" ? "no_research_record" : "record_undated";
      if (!pageLevel(t.html()) || t.api.result().reason !== want || t.published().value !== null) wrong.push([n, t.api.result().reason]);
    }
    check(`${m.file}: nothing published → the same answer whichever issuer the wallet points to`, wrong.length === 0, wrong);
  }

  // One dated record: the chooser is back, and only that record can be picked.
  {
    const t = load(m);
    const names = Object.keys(t.api.records);
    t.api.records["Fixture Dated Issuer"] = dated(t.api.records[names[0]]);
    await t.api.refresh(); await tick();
    const h = t.html(), opts = options(h);
    check(`${m.file}: no issuer → "No issuer selected", no score, grade, tier or metric`,
      /No issuer selected/.test(h) && !SCORE_RE.test(h) && !TIER_RE.test(h) && !METRIC_RE.test(h) && !/Issuer:/.test(h), h.slice(0, 300));
    check(`${m.file}: the chooser is a labelled .defi-select`, /<label for="(rwa-issuer-[a-z-]+)">Issuer<\/label>\s*<select id="\1" class="defi-select"/.test(h), h.slice(0, 600));
    check(`${m.file}: the dated record can be picked`, opts.some((o) => o.value === "Fixture Dated Issuer" && !/disabled/.test(o.attrs) && !/under review/.test(o.text)), opts);
    check(`${m.file}: records under review are listed, marked and not selectable`, names.every((n) =>
      opts.some((o) => o.value === esc(n) && /\bdisabled\b/.test(o.attrs) && o.text === esc(n) + " (under review)")), opts);
    check(`${m.file}: the banner of this page is told 1 record`, JSON.stringify(t.banner[t.banner.length - 1]) === JSON.stringify([m.file, 1]), t.banner);
    await t.api.setIssuer("Fixture Dated Issuer"); await tick();
    const shown = options(t.html());
    check(`${m.file}: the chooser stays above a shown record, on the issuer shown`,
      shown.some((o) => o.value === "Fixture Dated Issuer" && /\bselected\b/.test(o.attrs)) && shown.length === names.length + 2, shown);
    t.api.records["Fixture Dated Issuer"].as_of = null;
    await t.api.setIssuer("Fixture Dated Issuer"); await tick();
    check(`${m.file}: a record that loses its date takes the chooser and the count with it`,
      /No issuer has a dated research record yet/.test(t.html()) && t.banner[t.banner.length - 1][1] === 0, t.banner);
  }

  const t = load(m);
  const records = t.api.records || null;
  const realKey = records ? Object.keys(records)[0] : null;
  const lastResult = () => (typeof t.api.result === "function" && t.api.result()) || {};
  // From here on one record is usable, so the page answers issuer by issuer.
  if (records) records["Fixture Dated Issuer"] = dated(records[realKey], { aliases: ["Fixture Dated Alias"] });

  // Unknown issuer.
  {
    await t.api.setIssuer("Fixture Unknown Fund"); await tick();
    const h = t.html();
    check(`${m.file}: unknown issuer → insufficient "no research record", no number or metric`,
      /No research record/.test(h) && !SCORE_RE.test(h) && !TIER_RE.test(h) && !METRIC_RE.test(h), h.slice(0, 400));
    check(`${m.file}: unknown issuer exports as insufficient`, t.published().status === "insufficient" &&
      t.published().reason === "no_research_record");
  }
  check(`${m.file}: curated records are exposed for review`, !!records);
  if (!records) continue;
  // Substring of a curated key does not match.
  {
    const word = realKey.split(/[^A-Za-z]+/).find((w) => w.length > 3);
    await t.api.setIssuer(word + " Fixture Holdings"); await tick();
    check(`${m.file}: a name matching a curated key only by substring ("${word} …") is not resolved`,
      lastResult().reason === "no_research_record" && lastResult().issuer_id === null, lastResult());
  }
  // Shipped curated record: undated → withdrawn.
  {
    await t.api.setIssuer(realKey); await tick();
    const h = t.html();
    check(`${m.file}: shipped records are undated → withdrawn, no number`, lastResult().reason === "record_undated" &&
      /has no review date or source yet/.test(h) && !SCORE_RE.test(h) && !TIER_RE.test(h), lastResult());
  }
  // Fixture records.
  const base = t.api.records[realKey];
  const req = Object.keys(base).find((k) => /ScoreBase$|^scoreBase$/.test(k));
  const partial = dated(base); delete partial[req];
  t.api.records["Fixture Partial Issuer"] = partial;
  t.api.records["Fixture Stale Issuer"] = dated(base, { review_by: "2026-01-01" });
  {
    await t.api.setIssuer("Fixture Dated Issuer"); await tick();
    const h = t.html();
    const p = t.published();
    check(`${m.file}: dated record → rendered with curated_research label, date and source`,
      /data-label="curated_research"/.test(h) && /2026-10-01/.test(h) && /fixture:\/\/research\/record/.test(h) && SCORE_RE.test(h), h.slice(0, 300));
    check(`${m.file}: dated record exports observed with value, issuer_id, as_of, source`, p.status === "observed" &&
      typeof p.value === "number" && lastResult().issuer_id === "Fixture Dated Issuer" && p.as_of === "2026-10-01T00:00:00.000Z" /* record date as the ISO start of that UTC day (#119) */ &&
      p.source === "fixture://research/record" && lastResult().label === "curated_research", p);
  }
  {
    await t.api.setIssuer("fixture  dated ALIAS"); await tick();
    check(`${m.file}: exact alias (case/space-insensitive) resolves`, lastResult().issuer_id === "Fixture Dated Issuer");
  }
  {
    await t.api.setIssuer("Fixture Partial Issuer"); await tick();
    const h = t.html();
    check(`${m.file}: record missing ${req} → partial, score withheld, field listed, not defaulted`,
      lastResult().reason === "record_incomplete" && new RegExp("Unavailable: " + req).test(h) && !SCORE_RE.test(h) &&
      t.published().status === "insufficient", lastResult());
  }
  {
    await t.api.setIssuer("Fixture Stale Issuer"); await tick();
    const h = t.html();
    check(`${m.file}: record past review date → stale, flagged`, lastResult().status === "stale" && /stale: review date passed/.test(h) &&
      t.published().status === "stale", lastResult());
  }
  {
    // A null issuer from the asset score clears the module.
    t.emit("Fixture Dated Issuer"); await tick();
    t.window.DefiRWAScore.activeIssuer = null;
    t.emit(null); await tick();
    check(`${m.file}: defi:rwa:issuer with null clears the module to unassigned`, lastResult().reason === "issuer_unassigned" &&
      /No issuer selected/.test(t.html()));
  }
}

// Legal headline wording.
{
  const m = MODULES.find((x) => x.file === "legal-compliance");
  const t = load(m);
  t.api.records["Fixture Dated Issuer"] = dated(t.api.records[Object.keys(t.api.records)[0]]);
  await t.api.setIssuer("Fixture Dated Issuer"); await tick();
  const h = t.html();
  check("legal: headline is a research review, not a compliance determination", !/Compliance Grade/.test(h) &&
    /Regulatory research review/.test(h) && /not a compliance determination and not legal advice/.test(h));
}

// S02-35: an issuer with only a dated custody record gets no oracle diagnostics.
{
  const cm = MODULES.find((x) => x.file === "custody-por"), om = MODULES.find((x) => x.file === "oracle-integrity");
  const c = load(cm), o = load(om);
  c.api.records["Fixture Custody Only"] = dated(c.api.records[Object.keys(c.api.records)[0]]);
  await c.api.setIssuer("Fixture Custody Only"); await o.api.setIssuer("Fixture Custody Only"); await tick();
  const quiet = (h) => !METRIC_RE.test(h) && !SCORE_RE.test(h) && !/latency|deviation|heartbeat|incident/i.test(h);
  check("custody-only issuer: custody observed, oracle page has no dated record and no diagnostics (S02-35)",
    c.published().status === "observed" && /No issuer has a dated research record yet/.test(o.html()) && quiet(o.html()), o.html().slice(0, 300));
  // The same with another issuer's oracle record on file: this issuer still has none.
  o.api.records["Fixture Oracle Only"] = dated(o.api.records[Object.keys(o.api.records)[0]]);
  await o.api.setIssuer("Fixture Custody Only"); await tick();
  check("custody-only issuer: beside a dated oracle record of another issuer, no record and no diagnostics (S02-35)",
    /No research record/.test(o.html()) && quiet(o.html()), o.html().slice(0, 300));
  check("custody-only issuer: oracle exports insufficient, no value", o.published().status === "insufficient" &&
    o.published().value === null && o.published().reason === "no_research_record", o.published());
}

// The asset score's issuer flows in when it is a curated key.
{
  const m = MODULES[0];
  const t = load(m, { activeIssuer: "Fixture Dated Issuer" });
  t.api.records["Fixture Dated Issuer"] = dated(t.api.records[Object.keys(t.api.records)[0]]);
  await t.api.refresh(); await tick();
  check("activeIssuer from the asset score is used when it resolves exactly", t.api.result().issuer_id === "Fixture Dated Issuer" &&
    t.api.result().status === "observed");
}

// The menu caption and the page subtitles are written for what is published
// today. When research dates the first record they have to change with it.
{
  const none = Object.values(usableOnPage).every((n) => n === 0);
  const caption = (read("_data/nav.yml").match(/^\s*caption:\s*(Curated dossiers.*)$/m) || [])[1] || "";
  check("menu caption: says the records are under review exactly while no page has a usable one", /records under review/.test(caption) === none, { caption, usableOnPage });
  for (const m of MODULES) {
    const subtitle = (read(`dashboard/${m.file}.html`).match(/^dashboard_subtitle:\s*(.*)$/m) || [])[1] || "";
    check(`${m.file}: subtitle says the records are under review exactly while none is usable`,
      /The records are under review; none is published yet\./.test(subtitle) === (usableOnPage[m.file] === 0), { subtitle, usable: usableOnPage[m.file] });
    check(`${m.file}: subtitle names the number of issuers in the table and no figure the page does not show`,
      new RegExp(`\\b${tracked[m.file]} tracked RWA issuers\\b`).test(subtitle) &&
      (usableOnPage[m.file] > 0 || !/score|grade|sharpe|latency|drawdown|correlation|history|trend|heatmap|metrics|badge/i.test(subtitle)), subtitle);
  }
}

// Every page that loads a module loads the gate first.
for (const page of ["audit-toolkit", "rwa-chatbot", ...MODULES.map((m) => m.file)]) {
  const h = read(`dashboard/${page}.html`);
  const gate = h.indexOf("rwa-research-record.js");
  const first = Math.min(...MODULES.map((m) => h.indexOf(`/assets/js/${m.file}.js`)).filter((i) => i >= 0));
  check(`dashboard/${page}.html loads rwa-research-record.js before the modules`, gate >= 0 && gate < first);
  const state = h.indexOf("/assets/js/state.js"), css = h.indexOf("/assets/css/states.css");
  check(`dashboard/${page}.html loads the shared state block and its styles`, state >= 0 && state < gate && css >= 0);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
