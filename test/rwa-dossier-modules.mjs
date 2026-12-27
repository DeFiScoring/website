// #128 — the six RWA research modules show no issuer, score, grade, tier or
// metric they have no dated research record for.
//
// Before: with no issuer set, five modules rendered a hard-coded issuer and
// scores of 797–850; an unknown issuer got a generic FALLBACK profile scored
// as observed ("300 · D · High Risk", "Oracle incidents (7-day) 49"); and the
// curated tables carried no date or source per record. Inputs here are
// synthetic and describe no real issuer.
import fs from "node:fs";
import vm from "node:vm";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const HELPER = read("assets/js/rwa-research-record.js");
const SNAP = read("assets/js/rwa-report-snapshot.js");
const GRADES = read("assets/js/rwa-grade-bands.js");   // #523: shared grade/tier table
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

function load(m, { activeIssuer = null } = {}) {
  const els = {};
  const el = (id) => (els[id] = els[id] || { innerHTML: "", addEventListener() {}, querySelector: () => null });
  const listeners = {};
  const window = {
    console: { warn() {}, log() {} },
    document: { readyState: "complete", getElementById: (id) => el(id), addEventListener() {} },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    dispatchEvent(e) { (listeners[e.type] || []).forEach((fn) => fn(e)); return true; },
    DefiRWAScore: { activeIssuer },
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, isNaN, isFinite, parseInt,
  };
  window.window = window;
  vm.runInNewContext(GRADES, window);
  vm.runInNewContext(SNAP, window);
  vm.runInNewContext(HELPER, window);
  vm.runInNewContext(read(`assets/js/${m.file}.js`), window);
  const api = window[m.api];
  return {
    window, api,
    html: () => els[m.el].innerHTML,
    published: () => window.DefiRwaReport.snapshot({ wallet: "0x" + "a".repeat(40) }).modules[m.key],
    emit: (issuer) => window.dispatchEvent({ type: "defi:rwa:issuer", detail: { issuer } }),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const dated = (base, extra) => Object.assign({}, base, { as_of: "2026-10-01", review_by: "2027-10-01",
  source: "fixture://research/record" }, extra || {});

for (const m of MODULES) {
  const src = read(`assets/js/${m.file}.js`);
  check(`${m.file}: no FALLBACK profile, no __fallback__, no default issuer in source`,
    !/FALLBACK|__fallback__|\|\|\s*"BlackRock \/ Securitize"/.test(src));

  // No issuer anywhere.
  {
    const t = load(m);
    await t.api.render(); await tick();
    const h = t.html();
    check(`${m.file}: no issuer → "No issuer selected", no score, grade, tier or metric`,
      /No issuer selected/.test(h) && !SCORE_RE.test(h) && !TIER_RE.test(h) && !METRIC_RE.test(h) && !/Issuer:/.test(h), h.slice(0, 300));
    const p = t.published();
    check(`${m.file}: no issuer → exports insufficient, issuer_unassigned`, p.status === "insufficient" && p.value === null &&
      p.reason === "issuer_unassigned" && t.api.result().issuer_id === null, p);
  }

  const t = load(m);
  const records = t.api.records || null;
  const realKey = records ? Object.keys(records)[0] : null;
  const lastResult = () => (typeof t.api.result === "function" && t.api.result()) || {};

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
      !SCORE_RE.test(h) && !TIER_RE.test(h), lastResult());
  }
  // Fixture records.
  const base = t.api.records[realKey];
  t.api.records["Fixture Dated Issuer"] = dated(base, { aliases: ["Fixture Dated Alias"] });
  const req = m.facts ? "transferRestrictions" : Object.keys(base).find((k) => /ScoreBase$|^scoreBase$/.test(k));
  const partial = dated(base); delete partial[req];
  t.api.records["Fixture Partial Issuer"] = partial;
  t.api.records["Fixture Stale Issuer"] = dated(base, { review_by: "2026-01-01" });
  {
    await t.api.setIssuer("Fixture Dated Issuer"); await tick();
    const h = t.html();
    const p = t.published();
    check(`${m.file}: dated record → rendered with curated_research label, date and source`,
      /data-label="curated_research"/.test(h) && /2026-10-01/.test(h) && /fixture:\/\/research\/record/.test(h) && SCORE_RE.test(h) !== !!m.facts, h.slice(0, 300));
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
      lastResult().reason === "record_incomplete" && new RegExp("Unavailable: " + req).test(h) && !SCORE_RE.test(h) &&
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
    t.window.DefiRWAScore.activeIssuer = null;
    t.emit(null); await tick();
    check(`${m.file}: defi:rwa:issuer with null clears the module to unassigned`, lastResult().reason === "issuer_unassigned" &&
      /No issuer selected/.test(t.html()));
  }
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
  const h = o.html();
  check("custody-only issuer: custody observed, oracle module shows no record and no diagnostics (S02-35)",
    c.published().status === "observed" && /No research record/.test(h) && !METRIC_RE.test(h) && !SCORE_RE.test(h) &&
    !/latency|deviation|heartbeat|incident/i.test(h), h.slice(0, 300));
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

// Every page that loads a module loads the gate first.
for (const page of ["audit-toolkit", "rwa-chatbot", ...MODULES.map((m) => m.file)]) {
  const h = read(`dashboard/${page}.html`);
  const gate = h.indexOf("rwa-research-record.js");
  const first = Math.min(...MODULES.map((m) => h.indexOf(`/assets/js/${m.file}.js`)).filter((i) => i >= 0));
  check(`dashboard/${page}.html loads rwa-research-record.js before the modules`, gate >= 0 && gate < first);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
