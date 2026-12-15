// Builds prototype/risk-pro/{treasury,performance}.html: the research prototypes
// for #783 (treasury payment calendar) and #784 (performance attribution).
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
import { allocate, localInstant } from "../worker/lib/risk/cash-allocator.js";
import { returns, pathFromReturns } from "../worker/lib/risk/performance-ledger.js";
import { treasurySection, performanceSection, freePreview } from "../worker/lib/risk/pro-report-sections.js";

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
const fmt = (s) => s == null ? "—" : (/^-?\\d+$/.test(s) ? Number(s).toLocaleString("en-US") : s);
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
document.getElementById("lpbody").innerHTML = '<p>Principal owed ' + DATA.lp.principal + ' + fees earned ' + DATA.lp.fees + ' = ' + DATA.lp.owed + ' receivable. Collected ' + DATA.lp.collected + '. Outstanding ' + DATA.lp.outstanding + '. Collecting is not new income.</p>';
const st = P.get("state"); if (st && DATA.states[st]) { const b = document.getElementById("statebox"); b.hidden = false; b.textContent = DATA.states[st]; }
reportControls("performance_attribution");
`;
  return page({ title: "#784 performance attribution · research prototype", body, data, script });
}

export function buildAll() {
  return new Map([["treasury.html", treasuryPage()], ["performance.html", performancePage()]]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const [rel, c] of buildAll()) fs.writeFileSync(path.join(OUT, rel), c);
  console.log("wrote", [...buildAll().keys()].map((k) => "prototype/risk-pro/" + k).join(", "));
}
