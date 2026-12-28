// /dashboard/analysis/ (#865): what the page's service may do, over the real scenario handler.
//   node test/analysis-page.mjs
import fs from "node:fs";
import { ENTRY, choicesOf, productService, refusalResult, runBody, runResult } from "../assets/js/pro/analysis-app.js";
import { holdingsOf } from "../assets/js/pro/stress-lab-view.js";
import { renderStudio } from "../assets/js/pro/analysis-studio-view.js";
import { ANALYSIS_SAMPLE as SAMPLE } from "../assets/js/pro/analysis-sample.js";
import { render } from "../scripts/analysis-sample.mjs";
import { world, A, PF, BARE, THEIRS } from "./lib/stress-lab-world.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600))); };
const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const w = await world();
const calls = [];
const api = async (method, path, body) => { calls.push([method, path]); return w.api(method, "/api/v1" + path, body && JSON.stringify(body)); };
const held = holdingsOf((await w.api("GET", `/api/v1/portfolios/${PF}/lookthrough`)).body.data);
const choices = choicesOf(held.assets);
const own = (o = {}) => productService({ entry: "portfolio", portfolio: PF, api, labels: held.labels, choices, name: "Your portfolio", cutoff: "2026-06-01T23:00:00.000Z", leave() {}, ...o });
const values = (r) => Object.fromEntries(r.exposures.map((x) => [x.name, x.value]));

const body = runBody(PF, "-15", [A.GOV]);
check("−15% is sent as an exact 0.15, downwards", body.parameters.magnitude === "0.15" && body.parameters.direction === "down" && runBody(PF, "-10", []).parameters.magnitude === "0.10");
check("the choices are every priced asset, then each one; the asset without a price is not offered", choices.length === 3 && choices[0].ids.length === 2 && !choices.some((c) => c.ids.includes(A.DARK)), choices);
// GOV is worth 30: 30 × 0.15 = 4.5. All priced: (1000 + 510 + 30) × 0.15 = 231.
const r = await own().included("portfolio", { question: A.GOV, shock: "-15" });
check("own portfolio: the governance holding of 30 loses 4.50", !r.unavailable && values(r)["Change in value"] === "−$4.50", r);
const all = await own().included("portfolio", { question: "all", shock: "-15" });
check("own portfolio: every priced asset of 1540 loses 231", values(all)["Change in value"] === "−$231.00", all);
const empty = await own({ choices: [] }).included("portfolio", { question: "none", shock: "-15" });
check("no priced asset: words and no request", empty.unavailable && !empty.exposures.length);
check("the answer says it is not a forecast, and its date", /not a forecast/.test(r.summary) && /2026-06-01 23:00 UTC/.test(r.summary));
check("it is stored once, and the page is told its id", w.runs() === 2);
const none = await own({ portfolio: BARE }).included("portfolio", { question: "all", shock: "-15" });
const theirs = await own({ portfolio: THEIRS }).included("portfolio", { question: "all", shock: "-15" });
check("no snapshot, or somebody else's portfolio: words, and no figure", [none, theirs].every((x) => x.unavailable && !x.exposures.length && !/\$/.test(x.summary)) && w.runs() === 2, [none, theirs]);
w.useQuota(100000);
const spent = await own().included("portfolio", { question: "all", shock: "-20" });
check("a spent daily limit is said, with no figure", spent.unavailable && /Daily limit reached/.test(spent.summary) && !spent.exposures.length, spent);
check("signed out: a way to sign in", refusalResult({ status: 401, body: {} }).link?.href === "/account/");
const gap = runResult({ assumptions: [], horizon: { value: "7", unit: "days" }, as_of: "2026-06-01T00:00:00Z", disclaimer: "x", status: "computed", results: [{ metric: "value_change", unit: "USD", value: null, reason: "no price" }] });
check("a missing figure is Unknown with its reason, never 0", gap.exposures[0].value === "Unknown" && gap.exposures[0].detail === "no price" && gap.exposures[0].status === "Not assessed");

const s = own();
check("nothing here can quote, start, cancel or pin, and no request is made for it", ["quote", "start", "status", "cancel", "refresh"].every((k) => s[k]().ok === false) && s.pin().ok === false && calls.every(([m, p]) => m === "POST" && p === "/scenarios/run"), calls);
const html = (mode) => renderStudio({ ...s.viewer(), mode, question: "all", shock: "-15", specialists: [], ...s.entryLabels(), scope: s.scope(), connectedFields: s.connectedFields(), included: null });
check("hosted: not offered, no button to start, no price", /Not offered yet/.test(html("hosted")) && !/get-quote|start-hosted|USD/.test(html("hosted")));
check("connected: the fields are listed and nothing is connected", /does not connect a client/.test(html("connected")) && /Loan health and coverage/.test(html("connected")));
check("own portfolio: only the choices that can be answered are offered", (html("included").match(/<option/g) || []).length === 6 && !/Trade flows|Source comparison|Baseline/.test(html("included")));
check("no figure before a run", own().baseline("portfolio", "all") === null);

check("the committed sample is what the lending engine gives", read("assets/js/pro/analysis-sample.js") === render());
const demo = productService({ entry: "position", portfolio: null, api, leave() {} });
const sample = await demo.included("position", { question: "stress", shock: "-15" });
check("sample: 1000 × 0.85 × 0.8 / 1000 = 0.6800, below the threshold", sample.exposures[0].value === "0.6800" && sample.exposures[0].status === "Below threshold", sample);
check("sample: the position without a price stays unknown in every shock", ["0", "-10", "-15", "-20"].every((x) => SAMPLE.results.book["stress/" + x].exposures.find((e) => e.name === "P-03").value === "Unknown"));
check("the sample scope says that it is a sample", /sample/i.test(demo.scope().book + demo.scope().revision));
let went = null;
for (const [entry, e] of Object.entries(ENTRY)) { productService({ entry, portfolio: null, api, leave: (u) => { went = u; } }).leave(); if (went !== e.back) fail++; }
own({ leave: (u) => { went = u; } }).leave();
check("every entry returns to its own page, a portfolio to that portfolio", went === "/dashboard/portfolios/?portfolio=" + PF, went);

check("off by default", /^analysis_studio: false$/m.test(read("_config.yml")));
const pages = { portfolio: "portfolios", position: "portfolio", event: "inbox", flow: "flows", report: "reports" };
check("each entry page offers Analyze, and only while the page exists", Object.entries(pages).every(([from, p]) => new RegExp(`\\{% if site\\.analysis_studio %\\}[^\\n]*/dashboard/analysis/\\?from=${from}'[^\\n]*>Analyze</a>[^\\n]*\\{% endif %\\}`).test(read(`dashboard/${p}.html`))));
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
