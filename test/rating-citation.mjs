// Rating citation, permalink data and changelog (#220) on the research
// fixtures. Covers:
//   - DefiCitation: rated, partially assessed, withheld (no number), missing
//     model version, older-than-snapshot flag, escaping, permalink encoding;
//   - lint: every rating in every fixture carries the fields a citation needs;
//     an explicit list of rating renderers either cites through DefiCitation
//     or renders an as-of (or "date unavailable") and a /methodology/ link;
//   - the citation and the permalink page link the methodology; the
//     methodology page has no hand-typed version or date (#220 A3, A5);
//   - every model version in use has a changelog entry dated on or before its
//     first snapshot; changelog ids, anchors and types are well formed;
//   - the JSON feed is valid JSON Feed 1.1 and matches the changelog;
//   - DefiResearchSource.rating(): current, superseded, corrected, withheld,
//     not found; changelog() filters by type;
//   - no new copy claims accuracy, a guarantee or a prediction.
import fs from "node:fs";
import path from "node:path";
import { resolvePublished } from "./lib/published-url.mjs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { functionSource } from "../scripts/browser-scorers.mjs";
import { REASON_CODES } from "../worker/lib/asset-bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(root, "assets/fixtures/research");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));
const js = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");

const warned = [];
const sandbox = { window: { console: { warn: (...a) => warned.push(a.join(" ")) } }, URLSearchParams, fetch: async (url) => {
  const f = path.join(root, url.replace(/^\//, "").replace(/\?.*$/, ""));
  if (!fs.existsSync(f)) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(f, "utf8")) };
} };
vm.createContext(sandbox);
for (const f of ["research-source.js", "rating-citation.js"]) vm.runInContext(js(f), sandbox);
const SRC = sandbox.window.DefiResearchSource, C = sandbox.window.DefiCitation;

// ── Component ────────────────────────────────────────────────────────────
const base = { subject_type: "asset", asset_id: "ast_x", snapshot_id: "ds-demo-2026-12-01", as_of: "2026-12-01T00:00:00Z", horizon: "P30D" };
const rated = { ...base, value: 35, band: "moderate", status: "rated", model_version: "asset-2026.12-demo" };
const t1 = C.text(rated, { name: "Aurelia" });
check("rated text: subject, value, band, as-of, model, horizon, link, methodology",
  /^Asset rating of Aurelia: 35\/100 severity, Moderate risk; as of 2026-12-01; model asset-2026\.12-demo; 30-day horizon; \/research\/rating\/\?id=ast_x&snapshot=ds-demo-2026-12-01; methodology \/methodology\/#asset-risk$/.test(t1), t1);
const h1 = C.html(rated, { name: "Aurelia" });
check("the text on screen is the copied text up to its links, and starts with a capital for every subject type",
  h1.includes('<span class="defi-cite__full">' + t1.split("; /research/")[0] + "</span>") && /^NFT collection rating: 35/.test(C.text({ ...rated, subject_type: "nft_collection" })) && /^Asset rating: 35/.test(C.text({ ...rated, subject_type: undefined })), [h1, t1]);
check("rated html: data-citation with subject, as-of, model attributes",
  /data-citation data-subject="asset" data-as-of="2026-12-01T00:00:00Z" data-model="asset-2026.12-demo"/.test(h1), h1);
check("rated html: summary is subject · band · date (the 390px form)", /<summary>.*asset<\/span> · Moderate risk · <time datetime="2026-12-01T00:00:00Z">2026-12-01<\/time>/.test(h1), h1);
check("rated html: record link is outside <details>, always visible", /<\/details> <span class="defi-cite__links"><a class="defi-cite__link" href="\/research\/rating\/\?id=ast_x&amp;snapshot=ds-demo-2026-12-01">/.test(h1), h1);
check("#220 A3: rated html links the methodology beside the record link, outside <details>",
  /<\/details> <span class="defi-cite__links"><a class="defi-cite__link"[^>]*>.*?<\/a> <span class="defi-cite__tail">· <a class="defi-cite__method" data-methodology href="\/methodology\/#asset-risk">Methodology/.test(h1), h1);
check("the separator before Methodology is in one unbreakable piece with it, so it never ends a line", !/<\/a> ·/.test(h1) &&
  /\.defi-cite__tail \{ white-space: nowrap; \}/.test(fs.readFileSync(path.join(root, "assets/css/research.css"), "utf8")), h1);
check("#220 A3: methodology_url is honoured when it is a /methodology/ path, and ignored otherwise",
  C.methodology({ ...rated, methodology_url: "/methodology/#ranking" }) === "/methodology/#ranking" &&
  C.methodology({ ...rated, methodology_url: "javascript:alert(1)" }) === "/methodology/#asset-risk" &&
  C.methodology({ ...rated, subject_type: "collection" }) === "/methodology/", null);
const nodate = { ...rated, as_of: null };
check("#220 A3: an unknown as-of is stated, never replaced by today's date",
  /as of date not recorded/.test(C.text(nodate)) && /date not recorded<\/time>/.test(C.html(nodate)) &&
  !(C.text(nodate) + C.html(nodate)).includes(new Date().toISOString().slice(0, 10)), C.text(nodate));
const wh = { ...base, value: null, band: null, status: "withheld", withheld_reason: "override_withholding", model_version: "asset-2026.12-demo" };
check("withheld: no number, says why", !/\/100|\b\d+ severity/.test(C.html(wh) + C.text(wh)) && /not scored: withheld by a reviewer/.test(C.text(wh)), C.text(wh));
// Every reason code the model contract can publish has words of its own; one it
// does not know is said to be undescribed, and only the console names it.
const reasonOf = (code) => (C.text({ ...wh, withheld_reason: code }).match(/not scored: ([^;]*);/) || [])[1];
check("every published reason code is cited in words", REASON_CODES.every((c) => reasonOf(c) && !/_/.test(reasonOf(c)) && reasonOf(c) !== reasonOf("some_new_reason")) &&
  new Set(REASON_CODES.map(reasonOf)).size === REASON_CODES.length, REASON_CODES.map((c) => [c, reasonOf(c)]));
warned.length = 0;
check("an unknown reason code: a general sentence, the code in the console only", reasonOf("another_new_reason") === "the recorded reason has no description yet" &&
  !/another_new_reason/.test(C.html({ ...wh, withheld_reason: "another_new_reason" })) && warned.length === 1 && /another_new_reason/.test(warned[0]), [reasonOf("another_new_reason"), warned]);
check("no reason at all is said as such", reasonOf(null) === "no reason recorded", reasonOf(null));
const pa = { ...base, value: null, band: null, status: "partially_assessed", withheld_reason: "required_dimension_insufficient", model_version: "m" };
check("partially assessed: named, no number", /partially assessed, no overall rating/.test(C.text(pa)) && /Partially assessed/.test(C.html(pa)) && !/\/100/.test(C.html(pa)), C.text(pa));
const nomodel = { ...rated, model_version: null };
check("missing model version is stated, never guessed", /model version not recorded/.test(C.text(nomodel)) && /data-model=""/.test(C.html(nomodel)), C.text(nomodel));
const old = { ...rated, as_of: "2026-11-28T00:00:00Z", snapshot_as_of: "2026-12-01T00:00:00Z" };
sandbox.window.DefiStatus = { badge: (s, o) => `<b data-state="${s}">${o.text}</b>` };
check("rating older than its snapshot (>24h) is flagged", /Older than snapshot/.test(C.html(old)) && /older than its snapshot/.test(C.text(old)) &&
  !/Older than snapshot/.test(C.html({ ...rated, snapshot_as_of: "2026-12-01T12:00:00Z" })), C.text(old));
const evil = C.html({ ...rated, asset_id: 'ast_"><img src=x>', model_version: "<script>" }, { name: "<b>N</b>" });
check("escapes names, ids and model text", ["<img", "<script", "<b>N"].every((markup) => !evil.includes(markup)) && evil.includes("&lt;script&gt;") && /ast_%22%3E%3Cimg/.test(evil), evil);

// #525: a critical condition travels with the citation in every rating state.
{
  const cc = { state: "active", codes: ["confirmed_exploit", "broken_backing"], as_of: "2026-12-01T00:00:00Z", text: "critical condition recorded: confirmed_exploit, broken_backing" };
  for (const [name, r] of [["rated", rated], ["withheld", wh], ["partially assessed", pa]]) {
    const x = { ...r, critical_condition: cc }, h = C.html(x);
    check(`#525: ${name} citation names the condition in the text and outside <details>, whatever the rating`,
      C.text(x).includes("; critical condition recorded: confirmed exploit, broken backing; ") &&
      /<\/details> <strong class="defi-cite__condition" data-critical-condition="confirmed_exploit broken_backing">Critical condition recorded: confirmed exploit, broken backing<\/strong>/.test(h), h);
  }
  check("#525: a condition past its review date says so", /broken backing \(review overdue\)/.test(C.text({ ...rated, critical_condition: { ...cc, state: "review_overdue" } })));
  const none = { ...rated, critical_condition: { state: "none_recorded", codes: [], text: "no critical condition recorded as of 2026-12-01" } };
  check("#525: absence is quoted with its date, with no badge and never as safety",
    C.text(none).includes("; no critical condition recorded as of 2026-12-01; ") && !/data-critical-condition/.test(C.html(none)) && !/\bsafe\b/i.test(C.html(none) + C.text(none)), C.text(none));
  check("#525: a record without the field makes no statement about conditions", !/condition/i.test(C.text(rated) + C.html(rated)));
  check("#525: condition codes are escaped", !C.html({ ...rated, critical_condition: { state: "active", codes: ['"><img src=x>'], text: "" } }).includes("<img"));
  const pages = { "research-asset.js": /snap\.critical_condition\)/, "research-compare.js": /x\.critical_condition\)/, "research-rating.js": /ans\.snapshot\.critical_condition/, "research-source.js": /critical_condition: s\.critical_condition/ };
  check("#525: the asset, comparison and rating pages pass the snapshot's condition to the citation", Object.entries(pages).every(([f, re]) => re.test(js(f))));
}

// ── Lint: fixtures carry citable ratings ─────────────────────────────────
const assetFiles = fs.readdirSync(path.join(FIX, "assets")).filter((f) => f.endsWith(".json"));
const NEED = ["snapshot_id", "as_of", "status", "horizon", "model_version", "value", "band"];
function citable(g) {
  if (!g) return "no rating";
  for (const k of NEED) if (!(k in g)) return "missing " + k;
  if (g.status === "rated" && (g.value == null || !g.band || !g.model_version)) return "rated without value/band/model";
  if (g.status !== "rated" && (g.value != null || !g.withheld_reason)) return "unrated with a value or without a reason";
  if (!/^\d{4}-\d{2}-\d{2}T/.test(g.as_of)) return "as_of not ISO";
  return "";
}
const uncited = [];
const firstSnap = {};
for (const f of assetFiles) {
  const d = JSON.parse(fs.readFileSync(path.join(FIX, "assets", f), "utf8"));
  for (const [date, s] of Object.entries(d.snapshots || {})) {
    const why = citable(s.rating);
    if (why) uncited.push(`${d.asset.name} ${date}: ${why}`);
    const mv = s.rating && s.rating.model_version;
    if (mv && (!firstSnap[mv] || date < firstSnap[mv])) firstSnap[mv] = date;
  }
}
for (const f of fs.readdirSync(FIX).filter((f) => /^rankings-.*\.json$/.test(f))) {
  for (const r of read(f).rows) { const why = citable(r.rating); if (why) uncited.push(`${f} ${r.name}: ${why}`); }
}
check(`every fixture rating is citable (${assetFiles.length} assets + rankings)`, !uncited.length, uncited.slice(0, 5));
check("lint catches an uncited rating (mutation)", citable({ ...rated, model_version: undefined }) !== "" && citable((({ as_of, ...x }) => x)(rated)) !== "", null);

// ── Lint: an explicit list of rating renderers (#220 A3) ─────────────────
// Every script that shows a rating, score or severity is listed here, by
// how it cites: "citation" renders through DefiCitation; "dated" renders an
// as-of (data-as-of, and "date unavailable" when there is none) and a
// /methodology/ link itself; "export" carries as_of and a /methodology/ URL
// in its records. Adding a rating renderer means adding it here.
const RENDERERS = {
  "research-index.js": "citation", "research-compare.js": "citation", "research-asset.js": "citation", "research-rating.js": "citation",
  "asset-watchlist-page.js": "citation",
  "risk-badge.js": "dated", "rwa-asset-score.js": "dated", "dashboard-score.js": "dated", "dashboard-watchlist.js": "dated", "score-breakdown.js": "dated", "score-lookup.js": "dated", "reviewer-report.js": "dated",
  "research-export.js": "export", "subject-search.js": "line",
};
// Known gaps, each with its follow-up.
const KNOWN_GAPS = {};
// Checked and not a rating renderer: lists watched items, shows no score.
const NOT_RENDERERS = { "watchlist.js": /\bscore\b|\/100|as_of/i };
const cites = {
  citation: (src) => /DefiCitation/.test(src),
  dated: (src) => /\/methodology\//.test(src) && /data-as-of/.test(src) && /date unavailable/.test(src),
  // One line in a result list: its date and its critical condition, and a link to the asset, whose page cites it.
  line: (src) => /"as of " \+/.test(src) && /condition\(r\)/.test(src) && /model_withdrawn/.test(src) && /critical_condition/.test(src),
  export: (src) => /\bas_of\b/.test(src) && /\/methodology\//.test(src),
};
const listed = Object.keys(RENDERERS);
check("renderer list: every listed renderer exists", listed.concat(Object.keys(KNOWN_GAPS), Object.keys(NOT_RENDERERS)).every((f) => fs.existsSync(path.join(root, "assets/js", f))));
const uncitedRenderers = listed.filter((f) => !cites[RENDERERS[f]](js(f)));
check(`renderer list: each of the ${listed.length} rating renderers cites its rating (${listed.join(", ")})`, !uncitedRenderers.length, uncitedRenderers);
const research = listed.filter((f) => /^research-(index|compare|asset|rating)\.js$/.test(f));
check("research page scripts that print /100 also call DefiCitation", research.length === 4 && research.every((f) => !/\/100/.test(js(f)) || /DefiCitation/.test(js(f))), research);
const callers = fs.readdirSync(path.join(root, "assets/js")).filter((f) => f !== "rating-citation.js" && /\.js$/.test(f) && /DefiCitation\.(html|text)\b|\bC\.(html|text)\(/.test(js(f)) && /DefiCitation/.test(js(f)));
check("renderer list: every script that calls DefiCitation is listed", callers.every((f) => f in RENDERERS), callers.filter((f) => !(f in RENDERERS)));
check("renderer list: the known gaps are still gaps (remove an entry once it cites)", Object.keys(KNOWN_GAPS).every((f) => !cites.dated(js(f)) && !cites.citation(js(f))), KNOWN_GAPS);
check("renderer list: the scripts recorded as not rendering a rating still show none", Object.entries(NOT_RENDERERS).every(([f, re]) => !re.test(js(f))), Object.keys(NOT_RENDERERS));
check("lint catches an uncited renderer (mutation)", !cites.dated(js("risk-badge.js").replace(/\/methodology\//g, "/x/")) && !cites.dated(js("dashboard-score.js").replace(/date unavailable/g, "")));
for (const f of ["research/index.html", "research/compare/index.html", "research/asset/index.html", "research/rating/index.html"]) {
  check(`${f} loads rating-citation.js before its page script`, /rating-citation\.js[\s\S]*research-(index|compare|asset|rating)\.js/.test(fs.readFileSync(path.join(root, f), "utf8")), f);
}

// ── Each dated renderer, run (#220 A3) ───────────────────────────────────
const TODAY = new Date().toISOString().slice(0, 10);
const noToday = (h) => !h.includes(TODAY);
// risk-badge.js under vm: the pill plus the citation inserted beside it.
async function badge(body) {
  const el = { attrs: { "data-protocol": "x" }, className: "", innerHTML: "", title: "", after: "", nextElementSibling: null,
    getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; }, hasAttribute() { return true; },
    insertAdjacentHTML(where, html) { if (where === "afterend") this.after = html; } };
  const document = { readyState: "complete", head: { appendChild() {} }, body: {}, createElement() { return {}; }, getElementById() { return null; }, querySelectorAll() { return [el]; } };
  const sb = { document, fetch: async () => ({ status: 200, json: async () => body }) };
  sb.window = sb;
  vm.runInNewContext(js("risk-badge.js"), sb);
  await new Promise((r) => setTimeout(r, 5));
  return el;
}
const scoreBody = { success: true, status: "observed", score: 72, band: "yellow", protocol: { name: "Demo" }, pillars: {}, coverage: 1 };
const bObs = await badge({ ...scoreBody, as_of: "2026-12-09T12:00:00.000Z" });
check("risk-badge: an observed score states its as-of in the accessible name and beside the pill, with a methodology link",
  /as of 2026-12-09/.test(bObs.attrs["aria-label"]) && bObs.attrs["data-as-of"] === "2026-12-09T12:00:00.000Z" &&
  /as of 2026-12-09/.test(bObs.after) && /href="\/methodology\/#protocol-safety-score-0100"/.test(bObs.after), { aria: bObs.attrs["aria-label"], after: bObs.after });
check("risk-badge: the accessible name and the tooltip start with the score, its scale and direction, and the band's name",
  ["aria-label"].map((k) => bObs.attrs[k]).concat(bObs.title).every((t) => t.startsWith("Protocol Safety Score 72 of 100, higher is safer. Yellow band. Demo · ")), { aria: bObs.attrs["aria-label"], title: bObs.title });
{
  // One vocabulary: the three names of methodology.md §3.5, never the words of an asset rating.
  const pills = await Promise.all([["green", 88], ["yellow", 64], ["red", 41]].map(([band, score]) => badge({ ...scoreBody, band, score, as_of: null })));
  const shown = pills.map((b) => b.innerHTML.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
  check("risk-badge: the bands read Green, Yellow and Red band", shown.join() === "Green band 88,Yellow band 64,Red band 41", shown);
  const sec = fs.readFileSync(path.join(root, "methodology.md"), "utf8").split("### 3.5 Protocol bands")[1].split("### 3.6")[0];
  check("risk-badge: every band it names is a band of methodology.md §3.5", ["Green", "Yellow", "Red"].every((b) => sec.includes(`**${b}** |`)));
  for (const f of ["risk-badge.js", "risk-scanner.js"])
    check(`${f}: no protocol band uses the words of an asset rating`, !/"(?:Low|Medium|High|Moderate|Elevated|Severe) risk"|"Medium"|"Healthy"/.test(js(f).replace(/^\s*\/\/.*$/gm, "")));
}
const bNo = await badge({ ...scoreBody, as_of: null });
check("risk-badge: a score without an as-of says 'date unavailable', never today's date",
  /date unavailable/.test(bNo.attrs["aria-label"]) && /date unavailable/.test(bNo.after) && noToday(bNo.attrs["aria-label"] + bNo.after), { aria: bNo.attrs["aria-label"], after: bNo.after });
const bStale = await badge({ ...scoreBody, status: "stale", age_seconds: 7 * 3600, as_of: "2026-12-09T12:00:00.000Z", reason: "upstream_http_503", source: "demo" });
check("risk-badge: a stale score names its band in words too, because its label gives the age", bStale.attrs["aria-label"].startsWith("Protocol Safety Score 72 of 100, higher is safer. Yellow band. "), bStale.attrs["aria-label"]);
check("risk-badge: a stale score keeps its as-of and the methodology link", /as of 2026-12-09/.test(bStale.after) && /\/methodology\//.test(bStale.after), bStale.after);
const bNone = await badge({ success: true, status: "insufficient", score: null });
check("risk-badge: no citation is added where no score is shown", bNone.after === "", bNone.after);
// methodology.md must hold the anchor the badge links to (kramdown auto id
// of "## 3. Protocol Safety Score (0–100)").
check("risk-badge: methodology.md has the Protocol Safety Score section the link names", /^## 3\. Protocol Safety Score \(0–100\)$/m.test(fs.readFileSync(path.join(root, "methodology.md"), "utf8")));

// rwa-asset-score.js headline citation.
const rwaSrc = js("rwa-asset-score.js");
const rwaCite = new Function("MODEL_VERSION", `${functionSource(rwaSrc, "esc")}; const METHODOLOGY_URL = "/methodology/"; ${functionSource(rwaSrc, "citeHtml")}; return citeHtml;`)("rwa-asset-2");
const rwaHead = functionSource(rwaSrc, "headlineHtml");
const rDated = rwaCite({ as_of: "2026-11-30", model_version: "rwa-asset-2" }), rNo = rwaCite({ as_of: null, model_version: "rwa-asset-2" });
check("rwa-asset-score: the observed headline carries the citation", /\$\{citeHtml\(scored\)\}/.test(rwaHead), null);
check("rwa-asset-score: the headline states the evidence as-of, the model and a methodology link",
  /As of <time datetime="2026-11-30">2026-11-30<\/time> · model rwa-asset-2 · <a href="\/methodology\/" data-methodology>Methodology<\/a>/.test(rDated), rDated);
check("rwa-asset-score: an unknown as-of reads 'date unavailable', never today's date", /As of: date unavailable/.test(rNo) && noToday(rNo), rNo);

// dashboard-score.js "Last updated" line (functions run against a stub DOM).
const dsSrc = js("dashboard-score.js");
function stubNode() {
  return { textContent: "", attrs: {}, children: [], setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(n) { this.children.push(n); return n; }, get text() { return this.textContent + this.children.map((c) => c.textContent).join(""); } };
}
const drawUpdatedFor = (node) => new Function("el", "document", `var METHODOLOGY_URL = "/methodology/#model-versioning"; ${functionSource(dsSrc, "dateText")}; ${functionSource(dsSrc, "drawUpdated")}; return drawUpdated;`)(
  () => node, { createTextNode: (t) => ({ textContent: t }), createElement: () => ({ textContent: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }) });
const n1 = stubNode(); drawUpdatedFor(n1)({ updated_at: "2026-12-09T12:00:00.000Z", model: "2026.11" }, true);
const link1 = n1.children.find((c) => c.href);
check("dashboard-score: a shown score states when it was computed, its model and links the methodology",
  /^Last updated .+ · model 2026\.11 · Methodology$/.test(n1.text) && link1 && link1.href === "/methodology/#model-versioning" && n1.attrs["data-as-of"] === "2026-12-09T12:00:00.000Z", n1.text);
const n2 = stubNode(); drawUpdatedFor(n2)({ updated_at: null, model: "2026.11" }, true);
check("dashboard-score: a score without updated_at says 'date unavailable', never today's date", /^Last updated: date unavailable · model 2026\.11 · Methodology$/.test(n2.text) && noToday(n2.text), n2.text);
const n3 = stubNode(); drawUpdatedFor(n3)({ updated_at: "garbage" }, true);
check("dashboard-score: an unreadable updated_at is 'date unavailable', not 'Invalid Date'", /date unavailable/.test(n3.text) && !/Invalid/.test(n3.text), n3.text);
const n4 = stubNode(); drawUpdatedFor(n4)({ updated_at: null }, false);
check("dashboard-score: no score shown, no citation", n4.text === "", n4.text);
check("dashboard-score: the breakdown rows carry the score's as-of and model for the modal", /data-factor-as-of/.test(dsSrc) && /drawFactors\(data\.factors, data\)/.test(dsSrc));

// dashboard-watchlist.js: each watched wallet's latest score.
const wlSrc = js("dashboard-watchlist.js");
const scoredCell = new Function(`var esc = String; ${functionSource(wlSrc, "scoredCell")}; return scoredCell;`)();
check("watched wallets: a score is dated by its own scored_at", /data-as-of="2026-12-09T12:00:00\.000Z"/.test(scoredCell({ score: 640, scored_at: "2026-12-09T12:00:00.000Z" })));
check("watched wallets: a score without a readable date says 'date unavailable', never today's date or 'Invalid Date'",
  [null, undefined, "garbage"].every((t) => { const h = scoredCell({ score: 640, scored_at: t }); return /date unavailable/.test(h) && noToday(h) && !/Invalid/.test(h); }));
check("watched wallets: a wallet with no score has no as-of", !/data-as-of/.test(scoredCell({ score: null, scored_at: "2026-12-09T12:00:00.000Z" })));
const wlMethod = /METHODOLOGY_URL = "([^"]+)"/.exec(wlSrc.replace(/"\s*\+\s*"/g, ""))[1]; // joined literals, as published-links.mjs reads them
check("watched wallets: the scale is stated and links the section of the methodology that explains the score",
  /wallet score from 300 to 850/.test(wlSrc) && /^\/methodology\/#wallet-score-/.test(wlMethod) && resolvePublished(root, wlMethod)?.anchorOk, wlMethod);

// score-breakdown.js modal citation.
const sbBox = { window: {}, document: { addEventListener() {} } };
vm.createContext(sbBox);
vm.runInContext(js("score-breakdown.js"), sbBox);
const sbCite = sbBox.window.DefiScoreBreakdown.citeHtml;
const sb1 = sbCite({ asOf: "2026-12-09T12:00:00.000Z", model: "2026.11" }), sb2 = sbCite({ asOf: "", model: "" });
check("score-breakdown: the modal states the score's as-of and model and links the methodology",
  /Score as of <time datetime="2026-12-09T12:00:00.000Z">2026-12-09<\/time> · model 2026\.11 · <a href="\/methodology\/#model-versioning" data-methodology>/.test(sb1), sb1);
check("score-breakdown: without a date it says 'date unavailable' and 'model version not recorded', never today's date",
  /date unavailable/.test(sb2) && /model version not recorded/.test(sb2) && noToday(sb2), sb2);

// reviewer-report.js inputs list.
const rrBox = { window: {} };
vm.createContext(rrBox);
vm.runInContext(js("reviewer-report.js"), rrBox);
const RR = rrBox.window.DefiReviewerReport;
const rpt = (snapshot) => ({ report: { id: "rpt_x", content_hash: "sha256:" + "0".repeat(64), inputs: { model_versions: ["custody-1"] }, snapshot }, verification: { matches: true, content_hash: "sha256:" + "0".repeat(64) }, status: { status: "current", can_regenerate: true } });
const rr1 = RR.view(rpt({ as_of: "2026-12-01T09:00:00Z", generated_at: "2026-12-01T10:00:00Z" })), rr2 = RR.view(rpt({ generated_at: "2026-12-01T10:00:00Z" })), rr3 = RR.view(rpt({}));
check("reviewer-report: inputs state the content's as-of and link the methodology beside the models",
  /As of: <time datetime="2026-12-01T09:00:00Z" data-as-of>2026-12-01 09:00 UTC<\/time>/.test(rr1) && /Models: custody-1 · <a href="\/methodology\/#model-versioning" data-methodology>/.test(rr1), rr1);
check("reviewer-report: without an as_of it names the generation time as such", /2026-12-01 10:00 UTC<\/time> \(when the snapshot was generated\)/.test(rr2), rr2);
check("reviewer-report: with no date at all it says 'date unavailable', never today's date", /As of: <span data-as-of="">date unavailable<\/span>/.test(rr3) && noToday(rr3.replace(/rpt_x|sha256:0+/g, "")), rr3);

// The permalink page links the methodology (#220 A3).
const rrSrc = js("research-rating.js");
check("research-rating.js: the permalink page links the methodology beside the model version", /\["Model version",[^\n]*data-methodology>Methodology<\/a>/.test(rrSrc) && /C\.methodology/.test(rrSrc));

// ── Methodology page: no hand-typed version or date (#220 A5) ────────────
{
  const meth = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
  const meta = (meth.match(/<div class="legal-meta">(.*?)<\/div>/) || [])[1] || "";
  check("methodology.md: the header version comes from _config.yml (site.defi.model_version), pinned to SCORE_MODEL_VERSION by test/facts.mjs",
    /\{\{\s*site\.defi\.model_version\s*\}\}/.test(meta), meta);
  const withoutLiquid = meta.replace(/\{\{[^}]*\}\}/g, "");
  // Drop markup by scanning for a closing ">", including a "<" that never
  // closes. A single tag-shaped replace leaves a truncated "<script" in place.
  let typed = "";
  for (let i = 0; i < withoutLiquid.length; i++) {
    if (withoutLiquid[i] !== "<") { typed += withoutLiquid[i]; continue; }
    const end = withoutLiquid.indexOf(">", i + 1);
    if (end < 0) break;
    i = end;
  }
  check("methodology.md: the header has no hand-typed version number or date", !/\d/.test(typed) && !/last updated/i.test(typed), typed);
  check("methodology.md: the version-history link resolves to the Model versioning section", /href="#model-versioning"/.test(meta) && /^### 1\.9 Model versioning$/m.test(meth));
}

// ── Changelog ────────────────────────────────────────────────────────────
const cl = read("changelog.json").entries;
const TYPES = ["model", "data-source", "coverage", "policy", "correction"];
const ids = new Set(cl.map((e) => e.id));
check("changelog ids unique", ids.size === cl.length, cl.map((e) => e.id));
const badEntry = cl.filter((e) => !TYPES.includes(e.type) || !e.id.startsWith("cl-" + e.date + "-") || e.url !== "/research/changelog/#" + e.id ||
  !e.title || !e.summary || !/^\d{4}-\d{2}-\d{2}$/.test(e.date));
check("changelog entries: known type, id = cl-<date>-…, url anchors to id, title and summary", !badEntry.length, badEntry.map((e) => e.id));
const missingModel = Object.entries(firstSnap).filter(([mv, date]) => !cl.some((e) => e.type === "model" && (e.model_versions || []).includes(mv) && e.date <= date));
check(`every model version in use (${Object.keys(firstSnap).join(", ")}) has a model entry dated on or before its first snapshot`, Object.keys(firstSnap).length >= 2 && !missingModel.length, missingModel);
const assetIds = new Set(assetFiles.map((f) => f.replace(/\.json$/, "")));
check("changelog asset_ids name fixture assets", cl.every((e) => (e.asset_ids || []).every((a) => assetIds.has(a))), null);

// ── Feed ─────────────────────────────────────────────────────────────────
const feed = read("changelog-feed.json");
check("feed: JSON Feed 1.1 with title and feed_url", feed.version === "https://jsonfeed.org/version/1.1" && feed.title && feed.feed_url === "/assets/fixtures/research/changelog-feed.json", feed.version);
check("feed: one item per changelog entry, same id and url", feed.items.length === cl.length && feed.items.every((i) => ids.has(i.id) && i.url === "/research/changelog/#" + i.id), feed.items.map((i) => i.id));
check("feed: items newest first with RFC 3339 dates", feed.items.every((i, k) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(i.date_published) &&
  (k === 0 || feed.items[k - 1].date_published >= i.date_published)), feed.items.map((i) => i.date_published));
check("feed: every item has content_text and its type as a tag", feed.items.every((i) => i.content_text && TYPES.some((t) => i.tags.includes(t))), null);

// ── Source adapter ───────────────────────────────────────────────────────
const KEL = "ast_jn60j9fsdsy974xa0emy4ey22m";
const kel = await SRC.rating(KEL, "ds-demo-2026-12-01");
check("rating(): KEL 12-01 is current, corrected once, with related changelog", kel.ok && !kel.superseded_by && kel.corrections.length === 1 &&
  kel.changelog.some((e) => e.type === "correction") && kel.changelog.some((e) => e.type === "model"), kel);
const kelOld = await SRC.rating(KEL, "ds-demo-2026-11-24");
check("rating(): KEL 11-24 is superseded by 12-01 and keeps its own value and model", kelOld.ok && kelOld.superseded_by && kelOld.superseded_by.snapshot_id === "ds-demo-2026-12-01" &&
  kelOld.snapshot.rating.model_version === "asset-2026.11-demo" && !kelOld.corrections.length, kelOld.superseded_by);
const nf = await SRC.rating(KEL, "ds-demo-1999-01-01");
check("rating(): unknown snapshot is not-found and lists the published ones", !nf.ok && nf.reason === "not-found" && nf.snapshots.length === 2, nf);
const bad = await SRC.rating("not-an-id", "x");
check("rating(): malformed id is not-found without a fetch", !bad.ok && bad.reason === "not-found", bad);
const missing = await SRC.rating("ast_000000000000000000000000zz", "ds-demo-2026-12-01");
check("rating(): unknown asset is not-found", !missing.ok && missing.reason === "not-found", missing);
let flx = null;
for (const f of assetFiles) {
  const d = JSON.parse(fs.readFileSync(path.join(FIX, "assets", f), "utf8"));
  const s = Object.values(d.snapshots).find((x) => x.rating.withheld_reason === "override_withholding");
  if (s) { flx = await SRC.rating(d.asset.asset_id, s.snapshot_id); break; }
}
check("rating(): a reviewer-withheld rating has no value", flx && flx.ok && flx.snapshot.rating.value == null, flx && flx.snapshot.rating);
const allCl = await SRC.changelog({});
const corr = await SRC.changelog({ type: "correction" });
const none = await SRC.changelog({ type: "policy" });
check("changelog(): newest first, filter by type, empty filter keeps total", allCl.ok && allCl.entries[0].date >= allCl.entries.at(-1).date &&
  corr.entries.length === 1 && corr.total === cl.length && none.ok && none.entries.length === 0 && none.total === cl.length, { all: allCl.entries.length, corr: corr.entries.length });

// ── Copy ─────────────────────────────────────────────────────────────────
const copy = [JSON.stringify(cl), JSON.stringify(feed), js("rating-citation.js"), js("research-rating.js"), js("research-changelog.js"),
  fs.readFileSync(path.join(root, "research/rating/index.html"), "utf8"), fs.readFileSync(path.join(root, "research/changelog/index.html"), "utf8")].join("\n");
const claims = copy.match(/\b(accura(te|cy)|guarantee[ds]?|predicts?|prediction|safe to (buy|hold)|investment advice|reliable rating)\b/gi);
check("no accuracy, guarantee or prediction claims in citation, permalink or changelog copy", !claims, claims);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
