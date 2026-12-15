// Rating citation, permalink data and changelog (#220) on the research
// fixtures. Covers:
//   - DefiCitation: rated, partially assessed, withheld (no number), missing
//     model version, older-than-snapshot flag, escaping, permalink encoding;
//   - lint: every rating in every fixture carries the fields a citation needs,
//     and every research page script that prints a severity cites it;
//   - every model version in use has a changelog entry dated on or before its
//     first snapshot; changelog ids, anchors and types are well formed;
//   - the JSON feed is valid JSON Feed 1.1 and matches the changelog;
//   - DefiResearchSource.rating(): current, superseded, corrected, withheld,
//     not found; changelog() filters by type;
//   - no new copy claims accuracy, a guarantee or a prediction.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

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

const sandbox = { window: {}, URLSearchParams, fetch: async (url) => {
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
check("rated text: subject, value, band, as-of, model, horizon, link",
  /^asset rating of Aurelia: 35\/100 severity, Moderate risk; as of 2026-12-01; model asset-2026\.12-demo; 30-day horizon; \/research\/rating\/\?id=ast_x&snapshot=ds-demo-2026-12-01$/.test(t1), t1);
const h1 = C.html(rated, { name: "Aurelia" });
check("rated html: data-citation with subject, as-of, model attributes",
  /data-citation data-subject="asset" data-as-of="2026-12-01T00:00:00Z" data-model="asset-2026.12-demo"/.test(h1), h1);
check("rated html: summary is subject · band · date (the 390px form)", /<summary>.*asset<\/span> · Moderate risk · <time datetime="2026-12-01T00:00:00Z">2026-12-01<\/time>/.test(h1), h1);
check("rated html: record link is outside <details>, always visible", /<\/details> <a class="defi-cite__link" href="\/research\/rating\/\?id=ast_x&amp;snapshot=ds-demo-2026-12-01">/.test(h1), h1);
const wh = { ...base, value: null, band: null, status: "withheld", withheld_reason: "override_withholding", model_version: "asset-2026.12-demo" };
check("withheld: no number, says why", !/\/100|\b\d+ severity/.test(C.html(wh) + C.text(wh)) && /not scored: withheld by a reviewer/.test(C.text(wh)), C.text(wh));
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

// Every script that renders a severity number on a research page cites it.
const pageScripts = fs.readdirSync(path.join(root, "assets/js")).filter((f) => /^research-(index|compare|asset|rating)\.js$/.test(f));
const bare = pageScripts.filter((f) => /\/100/.test(js(f)) && !/DefiCitation/.test(js(f)));
check(`research page scripts that print /100 also call DefiCitation (${pageScripts.join(", ")})`, pageScripts.length === 4 && !bare.length, bare);
for (const f of ["research/index.html", "research/compare/index.html", "research/asset/index.html", "research/rating/index.html"]) {
  check(`${f} loads rating-citation.js before its page script`, /rating-citation\.js[\s\S]*research-(index|compare|asset|rating)\.js/.test(fs.readFileSync(path.join(root, f), "utf8")), f);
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
