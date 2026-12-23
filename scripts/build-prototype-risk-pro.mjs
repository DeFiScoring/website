// Builds prototype/risk-pro/*.html: the research prototypes for #783 (treasury
// payment calendar), #784 (performance attribution), #827 (mandate), #829
// (two-currency calendar), #805 (mobile review and handoff), #806 (research
// assistant), #807 (surface parity QA), #808 (diligence annex) and #822
// (organisation assurance panel).
// All figures are computed here by the real risk modules from synthetic
// fixtures and embedded as JSON. The pages fetch nothing, initiate no
// payment, withdrawal, transfer or trade, and are noindex. robots.txt already
// disallows /prototype/.
//
//   node scripts/build-prototype-risk-pro.mjs          write the pages
//   buildAll() → Map<relative path, content>           used by the test
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { allocate, localInstant } from "../worker/lib/risk/cash-allocator.js";
import { returns, pathFromReturns } from "../worker/lib/risk/performance-ledger.js";
import { treasurySection, performanceSection, freePreview } from "../worker/lib/risk/pro-report-sections.js";
import { validatePolicy, evaluatePolicy, withExceptions, dryRun } from "../worker/lib/risk/mandate.js";
import { obligationView } from "../worker/lib/risk/fx-treasury.js";
import { mobileReviewData, assistantData, parityData, annexData } from "./prototype-risk-distribution.mjs";
import { guard, seal, open, rotate, restoreSnapshot, exitManifest, offboard, CHANNELS, UNSUPPORTED, TENANT_ASSURANCE_VERSION } from "../worker/lib/risk/tenant-assurance.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "prototype/risk-pro");
const AS_OF = "2026-12-10T12:00:00Z";

function treasuryData() {
  const tz = "America/New_York";
  const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
  const input = {
    currency: "USD", settlement_tz: tz,
    sources: [
      { id: "Payroll account (restricted)", kind: "cash", amount: "50000", uses: ["payroll"] },
      { id: "Operating account", kind: "cash", amount: "60000" },
      { id: "Receipt R-4 (day 4)", kind: "receipt", amount: "30000", bank_credit_at: D(4, 15) },
      { id: "Receipt R-4 moved to day 2", kind: "receipt", amount: "30000", bank_credit_at: D(2, 15), scenario: "moved" },
      { id: "Facility F-1 (capacity unknown)", kind: "facility", limit: null, secured_by: ["Claim C-9"], available_at: D(1) },
      { id: "Claim C-9", kind: "claim", reviewed: true, amount: "20000", available_at: D(5) },
    ],
    bills: [
      { id: "Payroll", category: "payroll", amount: "80000", due_at: localInstant("2026-12-01", "17:00", tz) },
      { id: "Debt service", category: "debt", amount: "60000", due_at: localInstant("2026-12-03", "17:00", tz) },
      { id: "Vendor invoice", category: "vendor", amount: "50000", due_at: localInstant("2026-12-06", "17:00", tz) },
    ],
  };
  const cutoffs = Object.fromEntries(input.bills.map((b) => [b.id, { utc: b.due_at, local: `${b.due_at.slice(0, 10)} 17:00 ${tz}` }]));
  const ctx = (label) => ({ as_of: AS_OF, policy_version: "priority/due-date", evidence_ids: ["EV-201", "EV-202"], settlement_tz: tz, cutoffs, scenario_label: label });
  return {
    baseline: treasurySection(allocate(input), ctx("baseline")),
    moved: treasurySection(allocate(input, { scenarios: ["moved"] }), ctx("Receipt R-4 moved to day 2 (hypothetical)")),
    preview: freePreview("treasury_schedule"),
    states: {
      wrong_beneficiary: "Receipt R-7 names a different beneficiary. It is excluded and cannot cover a bill.",
      late_credit: "Receipt R-5 was credited after the 17:00 New York cutoff. It counts from the next day.",
      stale: "Evidence EV-188 is 52 hours old. Export is paused until it is refreshed.",
      empty: "No dated bills in this window.",
    },
  };
}

function performanceData() {
  const r = returns(pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]));
  const sec = performanceSection({ window: { from: "2026-11-01", to: "2026-11-30" }, reporting_ccy: "USD", benchmark_version: "hold-basket/1", fx_version: "fx-2026-11-30",
    opening: "100", flows: [{ kind: "investment_gain", amount: "20" }, { kind: "deposit", amount: "900" }, { kind: "investment_loss", amount: "-102" }], returns: r, lp: { owed: "107", collected: "60" } });
  return {
    section: sec, preview: freePreview("performance_attribution"),
    lp: { principal: "100", fees: "7", owed: "107", collected: "60", outstanding: "47" },
    states: {
      missing_mark: "Token Z has no price at 30 Nov. Its line is withheld and the portfolio ranking is suspended.",
      fx_revision: "The EUR rate for 30 Nov was revised. Your 1 Dec report is kept; a linked corrected version is available.",
      unsupported_benchmark: "No same-basket benchmark exists for this window, so no comparison is shown.",
      no_history: "Fewer than two valuations: no return can be computed yet.",
    },
  };
}

const css = `
:root{--bg:#0A0A0A;--fg:#F5F5F5;--mut:#A3A3A3;--line:#2A2A2A;--ok:#4ADE80;--warn:#FBBF24;--bad:#F87171;--acc:#00F5FF}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 Inter,system-ui,sans-serif}
.bar{background:#1C1A0C;border-bottom:1px solid #6B5A0A;color:#FDE68A;padding:8px 16px;font-size:14px}
main{max-width:1400px;margin:0 auto;padding:16px}
h1{font-size:24px;margin:8px 0}h2{font-size:18px;margin:24px 0 8px}
.k{color:var(--mut);font-size:14px}
button,select{min-height:44px;min-width:44px;padding:8px 14px;border-radius:8px;border:1px solid #3A3A3A;background:#171717;color:var(--fg);font:inherit;cursor:pointer}
button:focus-visible,summary:focus-visible,a:focus-visible,select:focus-visible{outline:3px solid var(--acc);outline-offset:2px}
a{color:var(--acc)}
.grid{display:grid;gap:16px}
.grid>*{min-width:0}
@media(min-width:1024px){.grid{grid-template-columns:1fr 1fr}}
.card{border:1px solid var(--line);border-radius:12px;padding:12px 16px;background:#111}
details{border:1px solid var(--line);border-radius:12px;margin:8px 0;background:#111}
summary{min-height:44px;padding:12px 16px;cursor:pointer;list-style-position:inside}
details>div{padding:0 16px 12px}
.s-ok::before{content:"✓ ";color:var(--ok)}.s-bad::before{content:"✕ ";color:var(--bad)}.s-warn::before{content:"! ";color:var(--warn)}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
.num{text-align:right;font-variant-numeric:tabular-nums}
.tablewrap{overflow-x:auto}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
[role=status]{min-height:24px}
@media print{.toolbar,.bar button{display:none}body{background:#fff;color:#000}.card,details{border-color:#999;background:#fff}}
`;

function page({ title, body, data, script }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title}</title>
<style>${css}</style>
</head>
<body>
<div class="bar" role="note"><strong>Research prototype</strong> · Simulated data · not the DeFi Scoring product. Nothing here moves money or places a trade. Add <code>?role=free</code>, <code>?role=denied</code> or <code>?state=…</code> to see other states.</div>
<main id="main">
${body}
</main>
<script type="application/json" id="data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script>
${script}
</script>
</body>
</html>
`;
}

const commonScript = `
const DATA = JSON.parse(document.getElementById("data").textContent);
const P = new URLSearchParams(location.search);
const role = P.get("role") || "pro";
const fmt = (s) => s == null ? "—" : (/^-?\\d+$/.test(s) ? Number(s).toLocaleString("en-US") : esc(s));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]));
function say(msg){ document.getElementById("live").textContent = msg; }
function reportControls(kind){
  const box = document.getElementById("report");
  if (role === "denied") { box.innerHTML = '<p class="s-bad">You do not have access to this portfolio’s reports. <a href="#main">Return to the calendar</a>.</p>'; return; }
  if (role === "free") { box.innerHTML = '<p class="s-warn">Pro feature. ' + esc(DATA.preview.value) + '</p><button type="button" disabled aria-disabled="true">Export locked</button> <a href="/pricing/">See plans</a>'; return; }
  box.innerHTML = '<div class="toolbar"><button type="button" id="add">Add to Pro report</button><button type="button" id="pdf">Export PDF</button><button type="button" id="rows">Export rows (CSV)</button></div>';
  let tries = 0;
  document.getElementById("add").onclick = () => say("Section added to report RPT-0042 as a frozen copy. Section hash " + currentSection().section_hash.slice(0, 19) + "…");
  document.getElementById("pdf").onclick = () => { tries++; say(tries === 1 ? "Export failed: renderer unavailable. Nothing was charged or sent. Press Export PDF to retry." : "PDF ready (simulated). Retrying returns the same file."); };
  document.getElementById("rows").onclick = () => say("CSV with " + currentSection().rows.length + " rows ready (simulated). Columns include UTC and local cutoffs, policy version and scenario.");
}
`;

function treasuryPage() {
  const data = treasuryData();
  const body = `
<h1>Treasury payment calendar</h1>
<p class="k">As of <time datetime="${AS_OF}">10 Dec 2026 12:00 UTC</time> · settlement zone America/New_York · policy priority/due-date · evidence EV-201, EV-202</p>
<div role="status" aria-live="polite" id="live"></div>
<div class="toolbar"><button type="button" id="scen" aria-pressed="false">Move receipt R-4 to day 2 (hypothetical)</button><button type="button" id="reset">Reset to recorded data</button></div>
<p id="scenlabel" class="k">Showing: recorded data</p>
<div class="grid">
<section aria-labelledby="h-bills"><h2 id="h-bills">Bills, next uncovered first</h2><div id="bills"></div></section>
<section aria-labelledby="h-alloc"><h2 id="h-alloc">Source allocation</h2><div class="tablewrap"><table id="alloc"><caption class="k">Amounts in USD. Each source is spent once.</caption><thead><tr><th scope="col">Bill</th><th scope="col">Source</th><th scope="col" class="num">Amount</th></tr></thead><tbody></tbody></table></div>
<h2>Exclusions</h2><ul id="excl"></ul></section>
</div>
<section aria-labelledby="h-rep"><h2 id="h-rep">Pro report</h2><div id="report"></div></section>
<section aria-labelledby="h-states"><h2 id="h-states">Other states</h2><ul>${Object.entries(data.states).map(([k, v]) => `<li><a href="?state=${k}">${k.replace(/_/g, " ")}</a></li>`).join("")}</ul><p id="statebox" class="card" hidden></p></section>`;
  const script = commonScript + `
let mode = "baseline";
const currentSection = () => DATA[mode];
function render(){
  const s = currentSection();
  const rows = [...s.rows].sort((a,b) => (b.shortfall !== "0") - (a.shortfall !== "0") || a.cutoff_utc.localeCompare(b.cutoff_utc));
  document.getElementById("bills").innerHTML = rows.map((r) => {
    const cls = r.shortfall === "0" ? "s-ok" : (r.status === "unresolved_bound" ? "s-warn" : "s-bad");
    const head = r.shortfall === "0" ? "Covered" : (r.shortfall_low !== r.shortfall_high ? "Gap " + fmt(r.shortfall_low) + "–" + fmt(r.shortfall_high) + " (capacity unknown)" : "Short " + fmt(r.shortfall));
    const settled = r.settled_display ? "Settled cash only" : "Includes funds not yet settled";
    return '<details><summary><span class="' + cls + '">' + esc(r.bill_id) + ': ' + head + '</span> · ' + fmt(r.amount) + ' USD due ' + esc(r.cutoff_local) + '</summary><div>'
      + '<p>Due ' + esc(r.cutoff_local) + ' (' + esc(r.cutoff_utc) + ' UTC). Priority policy ' + esc(r.policy_version) + '. ' + settled + '.</p>'
      + '<p>Covered ' + fmt(r.covered) + ' · shortfall range ' + fmt(r.shortfall_low) + '–' + fmt(r.shortfall_high) + '</p>'
      + '<p>Sources: ' + (r.sources ? esc(r.sources).replace(/;/g, ", ").replace(/:/g, " ") : "none") + '</p></div></details>';
  }).join("");
  document.querySelector("#alloc tbody").innerHTML = s.rows.flatMap((r) => (r.sources ? r.sources.split(";") : []).map((x) => { const i = x.lastIndexOf(":"); return '<tr><td>' + esc(r.bill_id) + '</td><td>' + esc(x.slice(0,i)) + '</td><td class="num">' + fmt(x.slice(i+1)) + '</td></tr>'; })).join("");
  document.getElementById("excl").innerHTML = s.exclusions.map((e) => '<li>' + esc(e.id) + ': ' + esc(e.reason.replace(/_/g, " ")) + '</li>').join("");
  document.getElementById("scenlabel").textContent = "Showing: " + (mode === "baseline" ? "recorded data" : s.scenario_label);
  document.getElementById("scen").setAttribute("aria-pressed", String(mode !== "baseline"));
}
document.getElementById("scen").onclick = () => { mode = "moved"; render(); say("Scenario applied. The recorded schedule is unchanged."); };
document.getElementById("reset").onclick = () => { mode = "baseline"; render(); say("Back to recorded data."); };
const st = P.get("state"); if (st && DATA.states[st]) { const b = document.getElementById("statebox"); b.hidden = false; b.textContent = DATA.states[st]; }
render(); reportControls("treasury_schedule");
`;
  return page({ title: "#783 treasury payment calendar · research prototype", body, data, script });
}

function performancePage() {
  const data = performanceData();
  const body = `
<h1>Performance attribution</h1>
<p class="k">Window 1–30 Nov 2026 · reporting currency USD · benchmark hold-basket/1 · FX fx-2026-11-30</p>
<div role="status" aria-live="polite" id="live"></div>
<div class="grid">
<section class="card" aria-labelledby="h-inv"><h2 id="h-inv">Your money: <span id="pnl"></span> USD</h2><p>Closing value minus everything you put in. It counts the 900 deposit in full, so a loss after a large deposit weighs heavily.</p></section>
<section class="card" aria-labelledby="h-twr"><h2 id="h-twr">Strategy: <span id="twr"></span> time-weighted</h2><p>How each dollar invested for the whole window did, ignoring when you added money. It uses a different denominator from the dollar figure.</p></section>
</div>
<section aria-labelledby="h-bridge"><h2 id="h-bridge">Return bridge</h2><div class="tablewrap"><table id="bridge"><caption class="k">Opening + gain + deposit − loss = closing (USD)</caption><thead><tr><th scope="col">Line</th><th scope="col" class="num">Amount</th></tr></thead><tbody></tbody></table></div></section>
<section aria-labelledby="h-lp"><h2 id="h-lp">Closed LP position</h2><details><summary>LP-1: <span id="lpout"></span> outstanding</summary><div id="lpbody"></div></details></section>
<section aria-labelledby="h-rep"><h2 id="h-rep">Pro report</h2><div id="report"></div></section>
<section aria-labelledby="h-states"><h2 id="h-states">Other states</h2><ul>${Object.entries(data.states).map(([k, v]) => `<li><a href="?state=${k}">${k.replace(/_/g, " ")}</a></li>`).join("")}</ul><p id="statebox" class="card" hidden></p></section>
<p class="k">${data.section.disclaimer}</p>`;
  const script = commonScript + `
const currentSection = () => DATA.section;
const line = (n) => DATA.section.rows.find((r) => r.line === n);
const frac = (s) => { const m = /^(-?\\d+)\\/(\\d+)$/.exec(s); return m ? (100 * Number(m[1]) / Number(m[2])).toFixed(1) + "%" : s; };
document.getElementById("pnl").textContent = fmt(line("investor_pnl").amount);
document.getElementById("twr").textContent = "+" + frac(line("strategy_return_twr").amount);
document.querySelector("#bridge tbody").innerHTML = DATA.section.rows.filter((r) => ["opening","investment_gain","deposit","investment_loss","closing"].includes(r.line))
  .map((r) => '<tr><th scope="row">' + esc(r.line.replace(/_/g, " ")) + '</th><td class="num">' + fmt(r.amount) + '</td></tr>').join("");
document.getElementById("lpout").textContent = fmt(DATA.lp.outstanding);
document.getElementById("lpbody").innerHTML = '<p>Principal owed ' + esc(DATA.lp.principal) + ' + fees earned ' + esc(DATA.lp.fees) + ' = ' + esc(DATA.lp.owed) + ' receivable. Collected ' + esc(DATA.lp.collected) + '. Outstanding ' + esc(DATA.lp.outstanding) + '. Collecting is not new income.</p>';
const st = P.get("state"); if (st && DATA.states[st]) { const b = document.getElementById("statebox"); b.hidden = false; b.textContent = DATA.states[st]; }
reportControls("performance_attribution");
`;
  return page({ title: "#784 performance attribution · research prototype", body, data, script });
}

function mandateData() {
  const at = "2026-12-10T00:00:00Z";
  const base = { id: "POL-7", owner: "Portfolio manager M-2", effective_from: "2026-01-01T00:00:00Z", scope: { group_by: "issuer" }, denominator: "portfolio_value", severity: "breach", override_expiry_days: 30, required_review: "Risk committee" };
  const prior = validatePolicy({ ...base, version: "v3", threshold: { percent: "80", op: "gt" } }).policy;
  const next = validatePolicy({ ...base, version: "v4 (proposed)", threshold: { percent: "60", op: "gt" } }).policy;
  const positions = [
    { asset_id: "ast_aaa", position_id: "Issuer A notes", value: "8004", groups: { issuer: "Issuer A", custodian: "Custodian K", oracle: "Oracle O1", bridge: "none", market: "Market M1", asset: "Issuer A notes" } },
    { asset_id: "ast_bbb", position_id: "Issuer B fund", value: "1996", groups: { issuer: "Issuer B", custodian: "Custodian K", oracle: "Oracle O2", bridge: "Bridge X", market: "Market M2", asset: "Issuer B fund" } },
  ];
  const frozen = [...positions];
  const unknownDenom = [...positions, { position_id: "Unpriced vault share", value: null, groups: { issuer: "Issuer C" } }];
  const ev = evaluatePolicy(prior, frozen, { at });
  const ex = withExceptions(ev, [{ id: "EX-12", key: "Issuer A", policy_id: "POL-7", policy_version: "v3", assigned_to: "Reviewer R-4", state: "approved", expires_at: "2026-12-31T00:00:00Z", trace: [{ at: "2026-12-02", by: "M-2", action: "requested" }, { at: "2026-12-03", by: "R-4", role: "Risk committee", action: "approved" }] }], { now: at });
  return { at, prior, next, positions, current: ex, dry: dryRun(prior, next, frozen, { at }), unknown: evaluatePolicy(prior, unknownDenom, { at }),
    preview: { value: "Compare a draft investment policy against the current revision and export the decision record." },
    evidence_ids: ["EV-X7-EXPOSURE", "EV-X7-POLICY"],
    exactCases: ["8000", "8004", "8006"].map((a) => ({ share: (Number(a) / 100).toFixed(2) + "%", state: evaluatePolicy(prior, [{ position_id: "a", value: a, groups: { issuer: "A" } }, { position_id: "b", value: String(10000 - Number(a)), groups: { issuer: "B" } }], { at }).decisions[0].state })) };
}

function fxData() {
  const at = "2026-12-20T00:00:00Z";
  const NY = { holidays: ["2026-12-25"] }, TGT = { holidays: ["2026-12-25", "2026-12-28"] };
  const usdRoute = { id: "US wire", tz: "America/New_York", cutoff: "15:00", credit_time: "17:00", min_bd: 0, max_bd: 1, calendar: NY, guaranteed: true };
  const eurRoute = { id: "EUR transfer", tz: "Europe/Berlin", cutoff: "14:00", credit_time: "16:00", min_bd: 1, max_bd: 2, calendar: TGT, guaranteed: false };
  const rates = [{ pair: "EUR/USD", bid: "1.08", ask: "1.09", as_of: "2026-12-17T00:00:00Z", version: "FX-17DEC", executable: true }];
  const payroll = obligationView({ id: "Payroll (USD)", ccy: "USD", amount: "5000", due_local: { date: "2026-12-22", time: "17:00", tz: "America/New_York" } }, [
    { id: "Settled USD balance", ccy: "USD", amount: "2000", credited_at: "2026-12-18T15:00:00Z" },
    { id: "Friday USD wire (after cutoff)", ccy: "USD", amount: "1000", instruction_at: "2026-12-18T21:00:00Z", route: usdRoute },
    { id: "EUR receipt 1,000 (partial, uncertain FX)", ccy: "EUR", amount: "1000", instruction_at: "2026-12-18T12:00:00Z", route: eurRoute },
    { id: "Late beneficiary credit", ccy: "USD", amount: "500", credited_at: "2026-12-23T14:00:00Z" },
  ], rates, { at });
  const vendor = obligationView({ id: "Vendor (EUR)", ccy: "EUR", amount: "2000", due_local: { date: "2026-12-29", time: "16:00", tz: "Europe/Berlin" } }, [
    { id: "Settled EUR balance", ccy: "EUR", amount: "800", credited_at: "2026-12-18T10:00:00Z" },
    { id: "CHF receipt (no FX route)", ccy: "CHF", amount: "300", credited_at: "2026-12-18T10:00:00Z" },
  ], rates, { at });
  return { at, views: [payroll, vendor], rates, preview: freePreview("treasury_schedule") };
}

function mandatePage() {
  const data = mandateData();
  const groups = ["issuer", "custodian", "oracle", "bridge", "market", "asset"];
  const options = groups.map((g) => `<option>${g}</option>`).join("");
  const body = `
<h1>Investment policy limits</h1>
<p id="mandate-scope" class="k">As of <time datetime="${data.at}">10 Dec 2026</time> · policy owner ${data.prior.owner} · review ${data.prior.required_review}</p>
<div role="status" aria-live="polite" id="live"></div>
<style>
#mandate-workspace input:not([type=checkbox]),#mandate-workspace textarea{min-height:44px;padding:8px 12px;border:1px solid #3a3a3a;border-radius:8px;background:#171717;color:inherit;font:inherit;max-width:100%}
#mandate-workspace :is(input,textarea):focus-visible{outline:3px solid var(--acc);outline-offset:2px}
#mandate-workspace textarea{display:block;width:100%;margin:8px 0;font-family:monospace}
#mandate-workspace ul{overflow-wrap:anywhere}
.mandate-field{display:grid;align-content:start;gap:4px;min-width:0}
</style>
<div id="mandate-workspace">
<details id="import-review"><summary>Review local positions</summary><div>
<p class="k">Use synthetic asset IDs ast_aaa and ast_bbb. Marks are frozen at the cutoff above. Unresolved rows stay in the comparison.</p>
<form id="entry" class="toolbar">
  <label class="mandate-field">Asset <select name="asset"><option value="ast_aaa">Issuer A notes</option><option value="ast_bbb">Issuer B fund</option></select></label>
  <label class="mandate-field">Quantity <input name="quantity" inputmode="decimal" size="10" required></label>
  <button type="submit">Add row to CSV</button>
</form>
<label for="csv">Local CSV</label>
<textarea id="csv" rows="5" spellcheck="false">asset_id,quantity
ast_aaa,1
ast_bbb,1</textarea>
<div class="toolbar"><button id="review-csv" type="button">Review CSV</button><button id="undo-csv" type="button">Undo edits</button><button id="cancel-csv" type="button">Cancel review</button></div>
<ul id="import-notes" aria-label="CSV review"></ul>
<label id="duplicate-confirm" hidden><input id="keep-duplicates" type="checkbox"> Retain duplicate rows as separate lots</label>
<button id="use-csv" type="button" disabled>Use reviewed positions</button>
</div></details>
<div class="grid">
<section class="card" aria-labelledby="h-prior"><h2 id="h-prior">Current policy ${data.prior.version}</h2><p>Single issuer above ${data.prior.threshold.percent}% of portfolio value is a breach.</p><ul id="prior"></ul></section>
<section class="card" aria-labelledby="h-next"><h2 id="h-next">Draft policy</h2>
<form id="draft">
  <div class="toolbar">
    <label class="mandate-field">Group by <select name="group">${options}</select></label>
    <label class="mandate-field">Denominator <select name="denominator"><option value="portfolio_value">Portfolio value</option><option value="assessed_value">Assessed value</option></select></label>
    <label class="mandate-field">Comparison <select name="operator"><option value="gt">Above</option><option value="ge">At or above</option></select></label>
    <label class="mandate-field">Limit (%) <input name="percent" inputmode="decimal" size="8" value="${data.next.threshold.percent}" required></label>
  </div>
  <div class="toolbar"><button type="submit">Run comparison</button><button type="button" id="reset-draft">Reset draft</button><button type="button" id="keep-revision">Keep revision for review</button></div>
</form>
<p id="comparison-basis" class="k"></p><ul id="next"></ul><p id="revision-status" class="k"></p>
</section>
</div>
<section aria-labelledby="h-exp"><h2 id="h-exp">Exposure by group</h2><div class="toolbar"><label for="grp">Group by </label><select id="grp">${options}</select></div>
<div class="tablewrap"><table id="exp"><caption id="coverage" class="k"></caption><thead><tr><th scope="col">Group</th><th scope="col">Position</th><th scope="col" class="num">Value (USD)</th></tr></thead><tbody></tbody></table></div></section>
<section aria-labelledby="h-exact"><h2 id="h-exact">Exact threshold check</h2><ul>${data.exactCases.map((c) => `<li>${c.share}: <span class="${c.state === "breach" ? "s-bad" : "s-ok"}">${c.state}</span></li>`).join("")}</ul>
<p class="s-warn">With an unpriced vault share the result is <strong>${data.unknown.decisions[0].state}</strong> (${data.unknown.decisions[0].reason.replace(/_/g, " ")}), not clear.</p></section>
<section aria-labelledby="h-ex"><h2 id="h-ex">Recorded exception</h2><div id="exc"></div><p><a href="treasury.html">Review cash deadlines and settlement scenarios</a></p></section>
<section aria-labelledby="h-rep"><h2 id="h-rep">Pro report</h2><div id="report"></div><button id="decision-pair" type="button" hidden>Download decision comparison</button><div id="attached-report" hidden></div></section>
</div>`;
  const client = buildSync({ entryPoints: [path.join(root, "scripts/prototype-mandate-client.js")],
    absWorkingDir: root, bundle: true, write: false, platform: "browser", target: "es2022", format: "iife" }).outputFiles[0].text;
  const script = commonScript + "\nlet mandateSection;\nconst currentSection = () => mandateSection;\n" + client;
  return page({ title: "#827 investment policy limits · research prototype", body, data, script });
}

function fxPage() {
  const data = fxData();
  const body = `
<h1>Treasury calendar · two currencies</h1>
<p class="k">Valued at <time datetime="${data.at}">20 Dec 2026</time> · rate EUR/USD bid ${data.rates[0].bid} / ask ${data.rates[0].ask} (${data.rates[0].version}) · conditional and late amounts are never spendable</p>
<div role="status" aria-live="polite" id="live"></div>
<section aria-labelledby="h-agenda"><h2 id="h-agenda">Agenda by due date</h2><div id="agenda"></div></section>
<section aria-labelledby="h-print"><h2 id="h-print">Print table</h2><div class="tablewrap"><table id="tbl"><caption class="k">Amounts in each obligation's currency.</caption><thead><tr><th scope="col">Obligation</th><th scope="col">Due (UTC)</th>${["settled", "guaranteed by deadline", "conditional", "restricted", "late", "unknown"].map((b) => `<th scope="col" class="num">${b}</th>`).join("")}<th scope="col" class="num">Shortfall</th></tr></thead><tbody></tbody></table></div></section>
<section aria-labelledby="h-rep"><h2 id="h-rep">Pro annex</h2><div id="report"></div></section>`;
  const script = commonScript + `
const currentSection = () => ({ section_hash: "sha256:fx-annex-preview", rows: DATA.views });
document.getElementById("agenda").innerHTML = DATA.views.map((v) => '<details><summary><span class="' + (v.shortfall === "0" ? "s-ok" : v.shortfall == null ? "s-warn" : "s-bad") + '">' + esc(v.obligation) + ': ' + (v.shortfall == null ? "not valued (missing FX route)" : "short " + fmt(v.shortfall) + " " + esc(v.ccy)) + '</span> · due ' + esc(v.due_utc) + '</summary><div><ul>'
  + v.rows.map((r) => '<li>' + esc(r.leg) + ': ' + esc(r.bucket.replace(/_/g, " ")) + (r.amount ? ' ' + esc(r.amount) + ' ' + esc(v.ccy) + (r.rate && r.rate !== "1" ? ' at ' + esc(r.rate) + ' (' + esc(r.side.replace(/_/g, " ")) + ')' : '') : '') + '</li>').join("") + '</ul></div></details>').join("");
document.querySelector("#tbl tbody").innerHTML = DATA.views.map((v) => '<tr><th scope="row">' + esc(v.obligation) + '</th><td>' + esc(v.due_utc) + '</td>' + ["settled","guaranteed_by_deadline","conditional","restricted","late","unknown"].map((b) => '<td class="num">' + esc(v.buckets[b]) + '</td>').join("") + '<td class="num">' + (v.shortfall == null ? "not valued" : esc(v.shortfall)) + '</td></tr>').join("");
reportControls("fx_annex");
`;
  return page({ title: "#829 two-currency treasury calendar · research prototype", body, data, script });
}

const denyBlock = `if (role === "denied") { document.getElementById("main").innerHTML = '<h1>No access</h1><p class="s-bad">You do not have access to this workspace. No private content is shown.</p><p><a href="?">Return</a></p><div role="status" aria-live="polite" id="live"></div>'; }`;

function mobileReviewPage() {
  const d = mobileReviewData();
  const body = `
<h1>Watchlist review · ${d.book}</h1>
<p class="k">As of <time datetime="2026-12-10T12:00:00Z">10 Dec 2026 12:00 UTC</time> · method 2026.11</p>
<p class="card"><strong>${d.coverage.priced} of ${d.coverage.total} positions priced</strong> · <strong>Monetary coverage unknown</strong></p>
<div role="status" aria-live="polite" id="live"></div>
<p id="statebox" class="card s-warn" hidden></p>
<section aria-labelledby="h-pos"><h2 id="h-pos">Positions (5 of 10 shown)</h2><ul id="pos"></ul></section>
<section aria-labelledby="h-dup"><h2 id="h-dup">Duplicate receipt</h2><p>${d.duplicate.a} and ${d.duplicate.b} may be the same claim.</p><button type="button" id="merge">Reconcile duplicate</button></section>
<section aria-labelledby="h-disp"><h2 id="h-disp">Disposition</h2><label for="disp">Disposition</label> <select id="disp"><option value="">Choose…</option><option>No change, evidence attached</option><option>Escalate to reviewer</option><option>Reduce limit at next review</option></select></section>
<section aria-labelledby="h-red"><h2 id="h-red">What leaves the workspace</h2><p>Leaves: ${d.leaves.join("; ")}.</p><p>Stays private: ${d.stays.join("; ")}.</p></section>
<div class="toolbar"><button type="button" id="save">Save exceptions-only report</button><a href="?view=handoff">Open reviewer handoff</a></div>`;
  const script = commonScript + `
${denyBlock}
if (role !== "denied") {
const st = P.get("state"), view = P.get("view");
const label = { current: "Current", stale: "Stale price", debt_unread: "Debt not read (not zero)", unpriced: "No price (value unknown)" };
document.getElementById("pos").innerHTML = DATA.positions.map((p) => '<li><strong>' + esc(p.label) + '</strong> (' + esc(p.kind) + '): ' + (p.value ? esc(p.value) : "value unknown") + ' · <span class="' + (p.state === "current" ? "s-ok" : "s-warn") + '">' + esc(label[p.state]) + '</span> · observed ' + esc(p.observed) + (p.method ? ' · ' + esc(p.method) : '') + '</li>').join("");
if (st && DATA.states[st]) { const b = document.getElementById("statebox"); b.hidden = false; b.innerHTML = esc(DATA.states[st]) + ' <a href="?">Retry from the latest snapshot</a>'; }
document.getElementById("merge").onclick = () => say("Duplicate reconciled. " + DATA.duplicate.merged + ".");
document.getElementById("disp").onchange = (e) => say("Disposition set: " + e.target.value + ".");
document.getElementById("save").onclick = () => {
  if (st === "missing_evidence" || st === "blocked_sharing" || st === "changed_book") { say("Not saved. " + DATA.states[st]); return; }
  if (!document.getElementById("disp").value) { say("Not saved. Choose a disposition first."); document.getElementById("disp").focus(); return; }
  say("Saved exceptions-only report RPT-0042 r1 (simulated). 9 of 10 priced; monetary coverage unknown.");
};
if (view === "handoff") {
  document.getElementById("main").innerHTML = '<h1>Reviewer handoff (read-only)</h1><div role="status" aria-live="polite" id="live"></div><p>Original snapshot: ' + esc(DATA.handoff.snapshot) + '</p><p>Later correction: ' + esc(DATA.handoff.correction) + '</p><p class="s-warn">Restriction: ' + esc(DATA.handoff.restriction) + '</p><p><a href="?">Return to the watchlist</a></p>';
}
}
`;
  return page({ title: "#805 mobile review and handoff · research prototype", body, data: d, script });
}

function assistantPage() {
  const d = assistantData();
  const body = `
<h1>Research assistant</h1>
<p class="k">Question: ${d.question} · evidence revision ${d.evidence_revision} · model ${d.model_revision}</p>
<div role="status" aria-live="polite" id="live"></div>
<p id="statebox" class="card s-warn" hidden></p>
<section aria-labelledby="h-facts"><h2 id="h-facts">Approved facts</h2><ul id="facts"></ul><p>Restrictions: <span id="restr"></span></p></section>
<section aria-labelledby="h-draft" id="draftsec"><h2 id="h-draft">Draft narrative (not approved)</h2><p id="draft"></p><p class="k" id="checks"></p></section>
<div class="toolbar"><button type="button" id="skip">Skip the assistant</button><button type="button" id="revoke">Revoke consent</button><button type="button" id="handoff">Ask a qualified person</button></div>
<section aria-labelledby="h-rej"><h2 id="h-rej">Rejected example</h2><p class="s-bad" id="rej"></p></section>`;
  const script = commonScript + `
${denyBlock}
if (role !== "denied") {
const st = P.get("state");
document.getElementById("facts").innerHTML = DATA.facts.map((f) => '<li>' + esc(f.text) + ' <span class="k">[' + f.cites.map(esc).join(", ") + ']</span>' + (f.caveats.length ? ' · <span class="s-warn">' + f.caveats.map((c) => esc(c.replace(/_/g, " "))).join(", ") + '</span>' : '') + '</li>').join("");
document.getElementById("restr").textContent = DATA.restrictions.map((r) => r.replace(/_/g, " ")).join(", ");
const showDraft = () => { document.getElementById("draft").textContent = DATA.draft_text; document.getElementById("checks").textContent = "Every claim checked against cited evidence: " + (DATA.draft_check.critical === 0 ? "no critical finding" : DATA.draft_check.critical + " critical"); };
if (st && DATA.states[st]) { const b = document.getElementById("statebox"); b.hidden = false; b.innerHTML = esc(DATA.states[st]) + ' <a href="?">Return</a>'; }
if (st === "unavailable" || st === "revoked") document.getElementById("draftsec").hidden = true; else showDraft();
document.getElementById("rej").textContent = "A draft stating 10 of 10 priced contradicts the evidence (" + DATA.rejected_check.checks[0].field + " mismatch) and falls back to the approved facts.";
document.getElementById("skip").onclick = () => { document.getElementById("draftsec").hidden = true; say("Assistant skipped. The approved facts are complete without it."); };
document.getElementById("revoke").onclick = () => { document.getElementById("draftsec").hidden = true; say("Consent withdrawn. No model provider will be called. Approved facts remain."); };
document.getElementById("handoff").onclick = () => say("Handoff note prepared for a qualified reviewer (simulated). No recommendation is included.");
}
`;
  return page({ title: "#806 research assistant · research prototype", body, data: d, script });
}

function parityPage() {
  const d = parityData();
  const body = `
<h1>Surface parity QA</h1>
<p class="k">Pro file, ratings API v2 and connected assistant (MCP) from one store · wallet w1</p>
<div role="status" aria-live="polite" id="live"></div>
<div class="toolbar" role="group" aria-label="State">${["fresh", "shocked", "delayed", "historical", "corrected", "revoked"].map((s) => `<button type="button" data-s="${s}" aria-pressed="false">${s === "shocked" ? "−15% scenario" : s[0].toUpperCase() + s.slice(1)}</button>`).join("")}</div>
<p id="summary" class="card"></p>
<div class="tablewrap"><table id="cmp"><caption class="k">Value / missing reason per surface</caption><thead><tr><th scope="col">Field</th><th scope="col">Pro file</th><th scope="col">API v2</th><th scope="col">MCP</th></tr></thead><tbody></tbody></table></div>
<section aria-labelledby="h-chain"><h2 id="h-chain">Correction chain</h2><ul id="chain"></ul></section>`;
  const script = commonScript + `
${denyBlock}
if (role !== "denied") {
function show(s) {
  const v = DATA.states[s];
  document.querySelectorAll("[data-s]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.s === s)));
  const tb = document.querySelector("#cmp tbody");
  if (v.rows[0].denied) { tb.innerHTML = '<tr><td colspan="4" class="s-bad">Access revoked on every surface. No content is shown.</td></tr>'; document.getElementById("summary").textContent = "Revoked client: denied on Pro file, API v2 and MCP, including after restore."; say("Showing revoked state."); return; }
  const keys = Object.keys(v.rows[0].fields);
  tb.innerHTML = keys.map((k) => '<tr><th scope="row">' + esc(k) + '</th>' + v.rows.map((r) => { const f = r.fields[k]; return '<td>' + (f.value == null ? '<span class="s-warn">missing: ' + esc(f.missing) + '</span>' : esc(f.value)) + '</td>'; }).join("") + '</tr>').join("");
  document.getElementById("summary").textContent = "Version " + v.rows[0].version + " · as of " + v.rows[0].as_of + (v.rows[0].label ? " · " + v.rows[0].label : "") + " · discrepancies: " + v.discrepancies;
  document.getElementById("chain").innerHTML = (v.chain || DATA.states.corrected.chain).map((c) => '<li>' + esc(c.retired) + ' → <a href="#cmp">' + esc(c.successor) + '</a> (' + esc(c.reason.replace(/_/g, " ")) + ', ' + esc(c.at) + ')</li>').join("");
  say("Showing " + s + " state. " + v.discrepancies + " discrepancies.");
}
document.querySelectorAll("[data-s]").forEach((b) => b.onclick = () => show(b.dataset.s));
show(P.get("state") || "fresh");
}
`;
  return page({ title: "#807 surface parity QA · research prototype", body, data: d, script });
}

function annexPage() {
  const d = annexData();
  const body = `
<h1>Report builder · RPT-0042</h1>
<p class="k">Core Pro report: 3 positions, as of 15 Dec 2026. The appendix below is optional and separately entitled.</p>
<div role="status" aria-live="polite" id="live"></div>
<p><label><input type="checkbox" id="toggle"> Include “Institutional diligence” appendix</label></p>
<p class="card s-warn">External use disabled: ${d.external.missing.map((m) => m.replace(/_/g, " ")).join(", ")} pending. Classification remains with the reviewer.</p>
<section id="annex" hidden aria-labelledby="h-annex"><h2 id="h-annex">Institutional diligence · revision ${d.annex.revision} (supersedes ${d.annex.supersedes})</h2><div id="subjects"></div>
<h3>Model inventory</h3><div class="tablewrap"><table id="inv"><thead><tr><th scope="col">Id</th><th scope="col">Kind</th><th scope="col">Version</th><th scope="col">Validation</th><th scope="col">Approved use</th><th scope="col">Owner</th></tr></thead><tbody></tbody></table></div>
<p class="k" id="parity"></p></section>`;
  const script = commonScript + `
${denyBlock}
if (role !== "denied") {
const st = P.get("state");
const stateText = { verified: "verified", unverified: "unverified", missing: "missing", conflicting: "conflicting records", suppressed: "suppressed" };
document.getElementById("subjects").innerHTML = DATA.annex.sections.map((s) => '<details><summary>' + esc(s.subject) + ' (' + esc(s.kind.replace(/_/g, " ")) + ')</summary><ul>' + s.rows.map((r) => '<li><strong>' + esc(r.attribute.replace(/_/g, " ")) + '</strong>: <span class="' + (r.state === "verified" ? "s-ok" : "s-warn") + '">' + esc(stateText[r.state] || r.state) + '</span>' + (r.value ? ' · ' + esc(r.value) : '') + (r.limitation ? ' · ' + esc(r.limitation) : '') + (r.reason ? ' · ' + esc(r.reason.replace(/_/g, " ")) : '') + (r.source ? ' · source ' + esc(r.source) + ', effective ' + esc(r.effective_at) + ', reviewer ' + esc(r.reviewer) : '') + '</li>').join("") + '</ul></details>').join("");
document.querySelector("#inv tbody").innerHTML = DATA.annex.inventory.map((m) => '<tr>' + [m.id, m.kind.replace(/_/g, " "), m.version, m.validation_state, m.approved_use, m.owner].map((x) => '<td>' + esc(x) + '</td>').join("") + '</tr>').join("");
document.getElementById("parity").textContent = "PDF and machine-readable package: " + (DATA.parity.equal ? "identical permitted content" : "differ");
const t = document.getElementById("toggle");
if (st === "unavailable") { t.disabled = true; say("The appendix is unavailable. The core report is complete without it."); }
t.onchange = () => { document.getElementById("annex").hidden = !t.checked; say(t.checked ? "Appendix included." : "Appendix removed. Core report unchanged."); };
}
`;
  return page({ title: "#808 institutional diligence annex · research prototype", body, data: d, script });
}


/* #822: every figure below comes from worker/lib/risk/tenant-assurance.js run on
   a two-tenant synthetic store. Envelopes, IVs and digests are random per run,
   so only their outcomes (allowed, denied, present) are embedded: the page is
   byte-stable and shows no key, ciphertext or digest. */
async function assuranceData() {
  const now = "2026-12-15T00:00:00Z";
  const key = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const keyring = { current: "k1", keys: { k1: await key() }, retired: new Set() };
  const store = new Map();
  const put = async (id, tenant_id, kind, extra = {}) => store.set(id, { id, tenant_id, kind, file_name: `${kind}_${id}.pdf`, envelope: await seal(keyring, tenant_id, `private ${id}`), ...extra });
  await put("RPT-A1", "Tenant A", "report"); await put("RPT-A2", "Tenant A", "report", { restricted: true }); await put("BOOK-A1", "Tenant A", "book");
  await put("RPT-B1", "Tenant B", "report"); await put("BOOK-B1", "Tenant B", "book");
  const principal = (channel, extra = {}) => ({ user_id: "analyst-1", tenant_id: "Tenant A", roles: ["analyst"], channel, ...extra });
  const adminOk = { roles: ["tenant_admin"], access_review_valid_until: "2027-01-01T00:00:00Z" };
  const matrix = CHANNELS.map((ch) => {
    const g = guard(store, principal(ch, ch === "admin" ? adminOk : {}), { now, audit: [] });
    const cross = g.read("RPT-B1"), missing = g.read("RPT-ZZ");
    return { channel: ch, own: g.read("RPT-A1").status, cross: cross.status, same_as_missing: JSON.stringify(cross) === JSON.stringify(missing),
      leaks: /RPT-B1|\.pdf/.test(JSON.stringify(cross)), count: g.count().body.count };
  });
  const staleAdmin = guard(store, principal("admin", { roles: ["tenant_admin"], access_review_valid_until: "2026-12-01T00:00:00Z" }), { now }).read("RPT-A1").status;
  const revoked = offboard([principal("ui")], "analyst-1")[0];
  const revocation = CHANNELS.map((ch) => ({ channel: ch, status: guard(store, { ...revoked, channel: ch }, { now }).read("RPT-A1").status }));
  const ring2 = { ...keyring, keys: { ...keyring.keys, k2: await key() } };
  const rot = await rotate(ring2, [...store.values()], "k2");
  const retired = { ...rot.keyring, retired: new Set(["k1"]) };
  const rotation = { from: "k1", to: "k2", resealed: rot.records.filter((r) => r.envelope?.kid === "k2").length, total: rot.records.length,
    rotated_opens: (await open(retired, "Tenant A", rot.records.find((x) => x.id === "RPT-A1").envelope)).ok,
    old_envelope: (await open(retired, "Tenant A", store.get("RPT-A1").envelope)).error ?? "opened" };
  const restored = restoreSnapshot([...store.values()].map((x) => ({ ...x })), [{ id: "BOOK-A1", kind: "deleted" }, { id: "RPT-A2", kind: "restricted" }]);
  const restore = { deleted_stays_deleted: guard(restored, principal("api"), { now }).read("BOOK-A1").status === 404 && restored.get("BOOK-A1").envelope === null,
    restricted_stays_hidden: guard(restored, principal("ui"), { now }).read("RPT-A2").status === 404, permitted_restored: guard(restored, principal("ui"), { now }).read("RPT-A1").status === 200 };
  const m = await exitManifest(restored, "Tenant A", { requested_at: now });
  const exit = { version: m.version, format: m.format, requested_at: m.requested_at, included: m.included.map((i) => ({ id: i.id, kind: i.kind, digest: /^[0-9a-f]{64}$/.test(i.sha256) ? "sha256 present" : "missing" })),
    excluded: m.excluded, unsupported: m.unsupported };
  return {
    version: TENANT_ASSURANCE_VERSION, as_of: now, coverage: "Tenant A only · 5 channels · 3 records · synthetic",
    roles: [
      { person: "Analyst 1", role: "analyst", reviewed: "2026-12-01", status: "current" },
      { person: "Admin 1", role: "tenant_admin", reviewed: "2026-12-01", status: "current until 2027-01-01" },
      { person: "Admin 2", role: "tenant_admin", reviewed: "2026-11-01", status: "review overdue: admin reads refused (HTTP " + staleAdmin + ")" },
    ],
    signin: { policy: "Email sign-in with second factor", enterprise_sso: UNSUPPORTED.enterprise_sso },
    regions: { processing: "Single region (default)", regional_processing: UNSUPPORTED.regional_processing, customer_managed_keys: UNSUPPORTED.customer_managed_keys },
    matrix, revocation, rotation, restore, exit,
    offboarding: [
      { step: "Sessions and roles revoked", done: revocation.every((r) => r.status === 404) },
      { step: "Denied on every channel (UI, API, queue, viewer, admin)", done: revocation.every((r) => r.status === 404) },
      { step: "Portable export prepared", done: exit.included.length > 0 },
      { step: "Retention holds reviewed", done: false, note: "needs a named reviewer" },
    ],
    states: {
      export_progress: { cls: "s-warn", text: "Export EXP-7 in progress: 1 of 2 portable records written. You can leave this page; nothing is lost.", retry: false },
      verification_failed: { cls: "s-bad", text: "Export EXP-7 failed verification: a digest did not match. The file was not released. Retry builds it again from stored records.", retry: true },
      retention_hold: { cls: "s-warn", text: "Retention hold H-3 applies to RPT-A1 until 2027-03-31. It is excluded from deletion, not from export.", retry: false },
      revoked: { cls: "s-ok", text: "Access revoked for Analyst 1 on every channel. Their next request on any channel is denied.", retry: false },
      empty: { cls: "s-warn", text: "No records in this workspace yet. Nothing to export.", retry: false },
    },
    unrun: ["Real screen readers (VoiceOver, TalkBack, NVDA)", "Claude Design frames from #716 (owner design work)", "Server routes and a D1 store (S03 binding, #200)", "Independent review of release conditions (owner)"],
  };
}
const ASSURANCE = await assuranceData();

function assurancePage() {
  const d = ASSURANCE;
  const body = `
<h1>Organisation assurance</h1>
<p class="k">As of <time datetime="${d.as_of}">15 Dec 2026 00:00 UTC</time> · coverage: ${d.coverage} · ${d.version}</p>
<div role="status" aria-live="polite" id="live"></div>
<p id="statebox" class="card" hidden></p>
<div class="grid">
<section class="card" aria-labelledby="h-roles"><h2 id="h-roles">Role assignments</h2><div class="tablewrap"><table id="roles"><thead><tr><th scope="col">Person</th><th scope="col">Role</th><th scope="col">Last reviewed</th><th scope="col">Status</th></tr></thead><tbody></tbody></table></div></section>
<section class="card" aria-labelledby="h-policy"><h2 id="h-policy">Sign-in and region</h2><ul id="policy"></ul></section>
</div>
<section aria-labelledby="h-matrix"><h2 id="h-matrix">Separation check</h2><p class="k">Analyst in Tenant A reading its own record, a Tenant B record and a missing one.</p><div class="tablewrap"><table id="matrix"><thead><tr><th scope="col">Channel</th><th scope="col">Own record</th><th scope="col">Other tenant</th><th scope="col">Same as missing</th><th scope="col" class="num">Visible count</th></tr></thead><tbody></tbody></table></div></section>
<section aria-labelledby="h-keys"><h2 id="h-keys">Encryption and restore</h2><ul id="keys"></ul></section>
<section aria-labelledby="h-exit"><h2 id="h-exit">Portable export</h2><div id="exit"></div><div class="toolbar"><button type="button" id="export">Prepare export</button></div></section>
<section aria-labelledby="h-off"><h2 id="h-off">Offboarding checklist · Analyst 1</h2><ul id="off"></ul><div class="toolbar"><button type="button" id="revoke">Revoke access</button></div></section>
<section aria-labelledby="h-states"><h2 id="h-states">Other states</h2><ul>${Object.keys(d.states).map((k) => `<li><a href="?state=${k}">${k.replace(/_/g, " ")}</a></li>`).join("")}</ul></section>
<section aria-labelledby="h-unrun"><h2 id="h-unrun">Not run (labelled)</h2><ul>${d.unrun.map((u) => `<li>${u}</li>`).join("")}</ul></section>`;
  const script = commonScript + `
${denyBlock}
if (role !== "denied") {
const yes = (b, t, f) => '<span class="' + (b ? "s-ok" : "s-bad") + '">' + (b ? t : f) + '</span>';
document.querySelector("#roles tbody").innerHTML = DATA.roles.map((r) => '<tr><td>' + esc(r.person) + '</td><td>' + esc(r.role) + '</td><td>' + esc(r.reviewed) + '</td><td><span class="' + (/overdue/.test(r.status) ? "s-warn" : "s-ok") + '">' + esc(r.status) + '</span></td></tr>').join("");
document.getElementById("policy").innerHTML = ['<li>Sign-in: ' + esc(DATA.signin.policy) + '</li>', '<li><span class="s-warn">Enterprise SSO: ' + esc(DATA.signin.enterprise_sso) + ' (not offered)</span></li>', '<li>Processing: ' + esc(DATA.regions.processing) + '</li>', '<li><span class="s-warn">Regional processing: ' + esc(DATA.regions.regional_processing) + '</span></li>', '<li><span class="s-warn">Customer-managed keys: ' + esc(DATA.regions.customer_managed_keys) + '</span></li>'].join("");
document.querySelector("#matrix tbody").innerHTML = DATA.matrix.map((m) => '<tr><th scope="row">' + esc(m.channel) + '</th><td>' + yes(m.own === 200, "allowed", "denied") + '</td><td>' + yes(m.cross === 404 && !m.leaks, "not found (nothing leaked)", "LEAK") + '</td><td>' + yes(m.same_as_missing, "identical", "differs") + '</td><td class="num">' + esc(m.count) + '</td></tr>').join("");
const R = DATA.rotation, S = DATA.restore;
document.getElementById("keys").innerHTML = ['<li>' + yes(R.resealed === R.total, "Key version " + esc(R.from) + " → " + esc(R.to) + ": " + esc(R.resealed) + " of " + esc(R.total) + " records re-sealed", "Rotation incomplete") + '</li>',
  '<li>' + yes(R.rotated_opens && R.old_envelope === "key_unavailable", "After retiring " + esc(R.from) + ", rotated records open; an old copy is unavailable", "Retired key still opens data") + '</li>',
  '<li>' + yes(S.deleted_stays_deleted, "Restoring an older snapshot keeps the deleted record deleted", "Deleted record reappeared") + '</li>',
  '<li>' + yes(S.restricted_stays_hidden && S.permitted_restored, "Restricted material stays hidden; permitted evidence is restored", "Restore exposed restricted material") + '</li>'].join("");
const X = DATA.exit;
document.getElementById("exit").innerHTML = '<p>' + esc(X.included.length) + ' portable record(s), ' + esc(X.format) + ', ' + esc(X.version) + '. Requested ' + esc(X.requested_at) + '.</p><ul>' + X.included.map((i) => '<li>' + esc(i.id) + ' (' + esc(i.kind) + ') · ' + esc(i.digest) + '</li>').join("") + X.excluded.map((e) => '<li><span class="s-warn">Excluded: ' + esc(e.ref.replace(/_/g, " ")) + ' (' + esc(e.reason) + ')</span></li>').join("") + '</ul>';
const off = () => DATA.offboarding.map((o) => '<li><span class="' + (o.done ? "s-ok" : "s-warn") + '">' + esc(o.step) + (o.done ? '' : ' · pending' + (o.note ? ': ' + esc(o.note) : '')) + '</span></li>').join("");
document.getElementById("off").innerHTML = off();
const box = document.getElementById("statebox");
function showState(k, focus){ const s = DATA.states[k]; box.hidden = false; box.className = "card " + s.cls; box.innerHTML = esc(s.text) + (s.retry ? ' <button type="button" id="retry">Retry export</button>' : '') + ' <a href="?">Return to the panel</a>'; if (s.retry) document.getElementById("retry").onclick = () => { showState("export_progress"); say("Export rebuilt from stored records. Verification runs again before release."); }; if (focus) box.querySelector("button,a").focus(); }
let attempts = 0;
document.getElementById("export").onclick = () => { attempts++; if (attempts === 1) { showState("verification_failed", true); say("Export failed verification. Nothing was released."); } else { showState("export_progress"); say("Export in progress."); } };
document.getElementById("revoke").onclick = () => { showState("revoked"); say("Access revoked on every channel."); };
const st = P.get("state"); if (st && DATA.states[st]) showState(st);
}
`;
  return page({ title: "#822 organisation assurance · research prototype", body, data: d, script });
}

export function buildAll() {
  return new Map([["treasury.html", treasuryPage()], ["performance.html", performancePage()], ["mandate.html", mandatePage()], ["fx-calendar.html", fxPage()],
    ["mobile-review.html", mobileReviewPage()], ["assistant.html", assistantPage()], ["parity.html", parityPage()], ["annex.html", annexPage()], ["assurance.html", assurancePage()]]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const [rel, c] of buildAll()) fs.writeFileSync(path.join(OUT, rel), c);
  console.log("wrote", [...buildAll().keys()].map((k) => "prototype/risk-pro/" + k).join(", "));
}
