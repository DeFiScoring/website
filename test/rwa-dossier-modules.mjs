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
  { file: "legal-compliance",     api: "DefiLegalCompliance",     key: "legalCompliance",     el: "legal-compliance-container", facts: true },
  { file: "liquidity-redemption", api: "DefiLiquidityRedemption", key: "liquidityRedemption", el: "liquidity-redemption-container" },
  { file: "oracle-integrity",     api: "DefiOracleIntegrity",     key: "oracleIntegrity",     el: "oracle-integrity-container" },
  { file: "yield-risk-adjusted",  api: "DefiYieldRiskAdjusted",   key: "yieldRiskAdjusted",   el: "yield-risk-adjusted-container" },
];
const TIER_RE = /Low Risk|Moderate Risk|Elevated Risk|High Risk/;
const SCORE_RE = />\s*[3-8]\d\d\s*</;
// Text that reads as a measurement (from the issue's reproduction).
const METRIC_RE = /\d+\s*ms\b|\d+(\.\d+)?%|incidents|drawdown|correlation|No registration found|Compliance Grade/i;

/**
 * live: the container finds the chooser and the retry button in its markup, so
 * that choose() and press() do what a reader does. wallet: what DefiWallet says first.
 */
function load(m, { activeIssuer = null, live = false, wallet } = {}) {
  const els = {}, bound = {}, spoken = [];
  let focus = null, follow = () => {};
  const found = (box) => (sel) => {
    if (!sel.startsWith("[") || !box.innerHTML.includes(sel.slice(1, -1))) return null;
    const node = { value: "", focus() { focus = sel; }, addEventListener: (type, fn) => { bound[sel] = { node, fn }; } };
    return node;
  };
  const el = (id) => {
    if (els[id]) return els[id];
    els[id] = { innerHTML: "", addEventListener() {}, focus() { focus = "container"; }, querySelector: () => null };
    if (live) els[id].querySelector = found(els[id]);
    return els[id];
  };
  const listeners = {};
  const banner = [];   // what the module tells the provenance banner: [page, usable records]
  const window = {
    console: { warn() {}, log() {} },
    document: { readyState: "complete", getElementById: (id) => el(id), addEventListener() {} },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    dispatchEvent(e) { (listeners[e.type] || []).forEach((fn) => fn(e)); return true; },
    DefiRWAScore: { activeIssuer },
    ...(wallet ? { DefiWallet: { onPageWallet(cb) { follow = cb; cb(wallet); } } } : {}),
    DefiRwaProvenance: { setUsableRecords: (page, n) => banner.push([page, n]) },
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, isNaN, isFinite, parseInt,
  };
  window.window = window;
  vm.runInNewContext(GRADES, window);
  vm.runInNewContext(SNAP, window);
  vm.runInNewContext(STATE, window);
  if (live) { window.document.body = {}; window.DefiStatus.announce = (_, text) => spoken.push(text); }
  vm.runInNewContext(HELPER, window);
  vm.runInNewContext(read(`assets/js/${m.file}.js`), window);
  const api = window[m.api];
  return {
    window, api, banner, focused: () => focus, heard: () => spoken, wallet: (now) => follow(now),
    press: (sel) => bound[sel].fn(),
    choose(name) { const { node, fn } = bound["[data-rwa-issuer-select]"]; node.value = name; return fn(); },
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
// What a shown record looks like: a score, or on the page of facts its first fact (#544).
const shows = (m, h) => m.facts ? /Registered in/.test(h) && !SCORE_RE.test(h) : SCORE_RE.test(h);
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
  const req = m.facts ? "transferRestrictions" : Object.keys(base).find((k) => /ScoreBase$|^scoreBase$/.test(k));
  const partial = dated(base); delete partial[req];
  t.api.records["Fixture Partial Issuer"] = partial;
  t.api.records["Fixture Stale Issuer"] = dated(base, { review_by: "2026-01-01" });
  {
    await t.api.setIssuer("Fixture Dated Issuer"); await tick();
    const h = t.html();
    const p = t.published();
    check(`${m.file}: dated record → rendered with curated_research label, date and source`,
      /data-label="curated_research"/.test(h) && /2026-10-01/.test(h) && /fixture:\/\/research\/record/.test(h) && shows(m, h), h.slice(0, 300));
    if (m.facts) check(`${m.file}: facts are exported without a number (#544)`, p.status === "insufficient" && p.value === null && p.reason === "facts_only" && lastResult().status === "observed", p);
    else check(`${m.file}: dated record exports observed with value, issuer_id, as_of, source`, p.status === "observed" &&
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
      lastResult().reason === "record_incomplete" && h.includes(m.facts ? ">Missing: transfer restrictions<" : ">Missing: base score<") && !shows(m, h) && !h.includes(req) && !SCORE_RE.test(h) &&
      t.published().status === "insufficient", lastResult());
  }
  {
    await t.api.setIssuer("Fixture Stale Issuer"); await tick();
    const h = t.html();
    check(`${m.file}: record past review date → stale, flagged`, lastResult().status === "stale" && /stale: review date passed/.test(h) &&
      t.published().status === (m.facts ? "insufficient" : "stale"), lastResult());
  }
  {
    // A null issuer from the asset score clears the module.
    t.emit("Fixture Dated Issuer"); await tick();
    check(`${m.file}: the wallet's issuer is followed while the reader chose none`, lastResult().issuer_id === "Fixture Dated Issuer", lastResult());
    t.window.DefiRWAScore.activeIssuer = null;
    t.emit(null); await tick();
    check(`${m.file}: defi:rwa:issuer with null clears the module to unassigned`, lastResult().reason === "issuer_unassigned" &&
      /No issuer selected/.test(t.html()));
  }
}

// The required fields of every table have words. One that has none is counted: its name in the code says nothing to a reader.
{
  const unnamed = [];
  for (const m of MODULES) {
    const t = load(m), first = t.api.records[Object.keys(t.api.records)[0]];
    const required = JSON.parse("[" + /required: \[([^\]]+)\]/.exec(read(`assets/js/${m.file}.js`))[1] + "]");
    t.api.records["Fixture Dated Issuer"] = dated(first);
    t.api.records["Fixture Empty Issuer"] = dated({});
    await t.api.setIssuer("Fixture Empty Issuer"); await tick();
    const said = (/>Missing: ([^<]*)</.exec(t.html()) || [])[1] || "";
    if (said.split(", ").length !== required.length || /\bfigures?\b/.test(said) || required.some((f) => /[A-Z]/.test(f) && t.html().includes(f))) unnamed.push([m.file, said]);
  }
  check("every required field of every page is named in words when it is missing", unnamed.length === 0, unnamed);
  const { window } = load(MODULES[0]);
  const page = { id: "x", title: "Fixture", required: ["scoreBase", "newField", "otherField"], table: { "Fixture Ok": dated({ scoreBase: 1, newField: 1, otherField: 1 }), "Fixture Gap": dated({}), "Fixture One": dated({ scoreBase: 1, otherField: 1 }) } };
  const says = (chosen) => /Missing: ([^<]*)</.exec(window.DefiRwaResearch.stateHtml(page, window.DefiRwaResearch.gate({ table: page.table, chosen, required: page.required })))[1];
  check("a missing field without words is counted, not printed as it is called in the code", says("Fixture Gap") === "base score and 2 more figures" && says("Fixture One") === "1 figure", [says("Fixture Gap"), says("Fixture One")]);
}

// What fails is said in words, with a way to try again, and never reads like a rating.
for (const m of MODULES) {
  const t = load(m, { live: true });
  const warned = [];
  t.window.console.warn = (...a) => warned.push(a.map(String).join(" "));
  t.api.records["Fixture Dated Issuer"] = dated(t.api.records[Object.keys(t.api.records)[0]]);
  const grades = t.window.DefiRwaGrades;
  t.window.DefiRwaGrades = undefined;   // a script of the page did not arrive
  const rec = t.api.records["Fixture Dated Issuer"], fact = rec.registeredIn;
  if (m.facts) rec.registeredIn = { toString() { throw new TypeError("gradeOf"); } };   // this page uses no grades: a value that cannot be drawn
  await t.api.setIssuer("Fixture Dated Issuer"); await tick();
  const h = t.html();
  check(`${m.file}: a failure is said in words, with Try again; the raw error is only in the console`,
    /data-state="error"/.test(h) && /could not be shown/.test(h) && /This says nothing about any issuer/.test(h) && /<button type="button"[^>]*data-rwa-retry>Try again</.test(h) &&
    !/undefined|Cannot read|TypeError|gradeOf/.test(h) && !SCORE_RE.test(h) && !TIER_RE.test(h) && warned.some((w) => /TypeError/.test(w)), [h, warned]);
  check(`${m.file}: a failure is not kept as an earlier result, and the export is told`, t.api.result().value === null &&
    t.published().status === "unavailable" && t.published().reason === "render_failed", t.published());
  t.window.DefiRwaGrades = grades;
  if (m.facts) rec.registeredIn = fact;
  t.press("[data-rwa-retry]"); await tick();
  check(`${m.file}: Try again shows the record once the page works, says so and keeps the reader there`, shows(m, t.html()) && t.published().status === (m.facts ? "insufficient" : "observed") &&
    t.focused() === "container" && t.heard().some((x) => / is shown\.$/.test(x)), [t.focused(), t.heard()]);
  const el = {};
  const bare = { console: { warn() {} }, document: { readyState: "complete", getElementById: (id) => (el[id] ||= { innerHTML: "" }) } };
  bare.window = bare;
  vm.runInNewContext(read(`assets/js/${m.file}.js`), bare);
  check(`${m.file}: without the shared script it says that the page did not load completely`, /did not load completely/.test(el[m.el].innerHTML) && !SCORE_RE.test(el[m.el].innerHTML), el);
}

// The reader's own choice, and a page that is drawn again.
for (const m of MODULES) {
  const t = load(m, { live: true, wallet: { status: "checking", wallet: null } });
  const keys = Object.keys(t.api.records), at = () => t.api.result().issuer_id;
  for (const n of ["Fixture One", "Fixture Two"]) t.api.records[n] = dated(t.api.records[keys[0]]);
  await t.api.render(); await tick();
  check(`${m.file}: drawing the page again shows what changed since the first time`, options(t.html()).some((o) => o.value === "Fixture One" && !/disabled/.test(o.attrs)), t.html().slice(0, 300));
  await t.choose("Fixture One"); await tick();
  t.wallet({ status: "wallet", wallet: "0x" + "1".repeat(40) });
  t.emit(null); await tick(); const kept = [at()];
  t.emit("Fixture Two"); await tick(); kept.push(at());
  check(`${m.file}: the wallet's issuer arrives late and does not replace the one the reader chose`, kept.join() === "Fixture One,Fixture One", kept);
  t.wallet({ status: "wallet", wallet: "0x" + "2".repeat(40) });
  t.emit("Fixture Two"); await tick();
  check(`${m.file}: for another wallet the page follows the wallet again`, at() === "Fixture Two", at());
  await t.choose("Fixture One"); await tick();
  await t.choose(""); t.emit(null); await tick();
  check(`${m.file}: a reader who takes the choice back gets the wallet's issuer, here none`, at() === null && t.api.result().reason === "issuer_unassigned", t.api.result());
}

// Control facts only, no regime (#544, option A).
{
  const REGIME = /\b(?:MiCA|SEC|NYDFS|NYAG|FCA|FINMA|BaFin|FinCEN|MAS|Reg [ADS]|40 Act)\b|\b[Rr]egulat(?:ory|or)\b/;
  const m = MODULES.find((x) => x.file === "legal-compliance");
  const t = load(m);
  const key = Object.keys(t.api.records)[0];
  t.api.records["Fixture Dated Issuer"] = dated(t.api.records[key]);
  await t.api.setIssuer("Fixture Dated Issuer"); await tick();
  const h = t.html();
  check("legal: the three facts, no score, grade, tier or trend", /Registered in/.test(h) && /Identity checks/.test(h) && /Transfer restrictions/.test(h) &&
    !SCORE_RE.test(h) && !TIER_RE.test(h) && !/<canvas|\/100/.test(h) && /not a compliance determination and not legal advice/.test(h), h);
  const files = [...MODULES.map((x) => `assets/js/${x.file}.js`), "dashboard/legal-compliance.html", "dashboard/issuer-due-diligence.html", "dashboard/index.html", "_data/nav.yml",
    "assets/js/rwa-report-snapshot.js", "assets/js/rwa-chatbot.js"];
  const hits = files.flatMap((f) => { const x = read(f).replace(/It names no regulatory regime/, "").match(REGIME); return x ? [`${f}: ${x[0]}`] : []; });
  check("no RWA page or record names a regulatory regime (#544)", !hits.length, hits);
  check("the regime check catches the wording that was removed", ["MiCA posture", "SEC-registered", "NYDFS Trust Charter", "Regulator", "Regulatory pillars"].every((x) => REGIME.test(x)), null);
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
