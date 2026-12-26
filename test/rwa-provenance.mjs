// Guards the honesty contract on the RWA research modules.
//
// Those pages render hand-compiled dossiers, not live feeds. The banner that
// says so is the only thing standing between a curated number and a reader who
// assumes it was verified today, so these checks treat a missing or malformed
// disclosure as a build failure — including for RWA pages added later, which
// is the case a human reviewer is most likely to miss.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { builtSite } from "./lib/built-site.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPORT_NAME = "RWA research export";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const MANIFEST = path.join(root, "assets/data/rwa-provenance.json");
const raw = fs.readFileSync(MANIFEST, "utf8");
let manifest = null;
try { manifest = JSON.parse(raw); } catch (e) { /* reported below */ }

check("provenance manifest is valid JSON", manifest !== null, raw.slice(0, 120));
check("manifest carries a dataset version", typeof manifest?.dataset_version === "string" && manifest.dataset_version.length > 0,
  manifest?.dataset_version);

// Every entry must carry the three things a reader needs to judge the figures:
// what kind of data it is, when it was last looked at, and where it came from.
const ISO = /^\d{4}-\d{2}-\d{2}$/;
for (const [key, e] of Object.entries(manifest?.modules || {})) {
  check(`${key}: has a summary`, typeof e.summary === "string" && e.summary.length > 10, e.summary);
  check(`${key}: has a detail paragraph`, typeof e.detail === "string" && e.detail.length > 40, e.detail);
  check(`${key}: reviewed_at is an ISO date`, ISO.test(e.reviewed_at || ""), e.reviewed_at);
  check(`${key}: reviewed_at is a real, non-future date`, (() => {
    if (!ISO.test(e.reviewed_at || "")) return false;
    const d = new Date(e.reviewed_at + "T00:00:00Z");
    return !isNaN(d.getTime()) && d.getTime() <= Date.now();
  })(), e.reviewed_at);
  check(`${key}: lists at least one source`, Array.isArray(e.sources) && e.sources.length > 0, e.sources);
  check(`${key}: says it is not a live feed`, /not a live|not independently|research summary|curated|inherits/i.test(
    `${e.summary} ${e.detail}`), e.summary);
}

// --- page wiring ------------------------------------------------------------
// An RWA page is any dashboard page that loads one of the curated-dossier
// modules. Discovering them from disk (rather than a hardcoded list) is what
// makes this catch a NEW page that forgets the banner.
const CURATED_MODULE_JS = [
  "rwa-asset-score.js", "issuer-due-diligence.js", "custody-por.js",
  "oracle-integrity.js", "liquidity-redemption.js", "legal-compliance.js",
  "portfolio-rwa-exposure.js", "yield-risk-adjusted.js", "rwa-audit-toolkit.js",
];
const dashDir = path.join(root, "dashboard");
const pages = fs.readdirSync(dashDir).filter((f) => f.endsWith(".html"));
const rwaPages = pages.filter((f) => {
  const s = fs.readFileSync(path.join(dashDir, f), "utf8");
  return CURATED_MODULE_JS.some((m) => s.includes(m));
});

check("found the RWA pages to guard", rwaPages.length >= 9, rwaPages);

for (const f of rwaPages) {
  const s = fs.readFileSync(path.join(dashDir, f), "utf8");
  const m = s.match(/data-rwa-provenance="([a-z0-9-]+)"/);
  check(`${f}: mounts a provenance banner`, !!m, f);
  check(`${f}: loads rwa-provenance.js`, s.includes("rwa-provenance.js"), f);
  if (m) {
    check(`${f}: banner key '${m[1]}' exists in the manifest`,
      !!manifest?.modules?.[m[1]], Object.keys(manifest?.modules || {}));
  }
}

// --- the banner prints a review date only above dated records ----------------
// Every issuer record behind these pages is undated, and the banner above them
// still read "Last reviewed 1 August 2026". The page's module now reports how
// many records it can show; the manifest keeps its dates for when there are some.
{
  const RECORD_PAGES = ["custody-por", "issuer-due-diligence", "legal-compliance", "liquidity-redemption", "oracle-integrity", "yield-risk-adjusted"];
  for (const k of RECORD_PAGES) {
    const page = fs.readFileSync(path.join(dashDir, `${k}.html`), "utf8");
    check(`${k}: the page says its banner waits for the record count`, page.includes(`<div data-rwa-provenance="${k}" data-usable-records=""></div>`));
    check(`${k}: the page's module reports the count under the page's own banner key`,
      fs.readFileSync(path.join(root, `assets/js/${k}.js`), "utf8").includes(`const PAGE = { id: "${k}",`));
  }
  // The four pages built on those records depend on them as well.
  for (const [k, js] of [["rwa-asset-score", "rwa-asset-score"], ["portfolio-rwa-exposure", "portfolio-rwa-exposure"], ["audit-toolkit", "rwa-audit-toolkit"], ["rwa-chatbot", "rwa-chatbot"]]) {
    check(`${k}: its banner waits for the record count, and its script reports one`,
      fs.readFileSync(path.join(dashDir, `${k}.html`), "utf8").includes(`<div data-rwa-provenance="${k}" data-usable-records=""></div>`) &&
      fs.readFileSync(path.join(root, `assets/js/${js}.js`), "utf8").includes(`setUsableRecords("${k}", `));
  }

  const SRC = fs.readFileSync(path.join(root, "assets/js/rwa-provenance.js"), "utf8");
  const mount = async (nodes, { manifestOk = true, readyState = "interactive" } = {}) => {
    const els = nodes.map(([key, count]) => {
      const attrs = { "data-rwa-provenance": key, ...(count === undefined ? {} : { "data-usable-records": count }) };
      return { innerHTML: "", writes: 0, getAttribute: (a) => (a in attrs ? attrs[a] : null), setAttribute: (a, v) => { attrs[a] = v; } };
    });
    const ready = [];
    const w = { document: { readyState, addEventListener: (t, fn) => ready.push(fn),
      querySelectorAll: () => els, querySelector: (sel) => els.find((e) => sel !== "[data-usable-records]" || e.getAttribute("data-usable-records") !== null) || null },
      fetch: async () => { if (!manifestOk) throw new Error("down"); return { ok: true, json: async () => manifest }; }, Promise, Array, Date, String, Number, isNaN };
    w.window = w;
    vm.runInNewContext(SRC, w);
    const settle = () => new Promise((r) => setTimeout(r, 5));
    await settle();
    return { w, els, settle, domReady: async () => { ready.forEach((fn) => fn()); await settle(); } };
  };
  {
    const own = manifest.modules["portfolio-rwa-exposure"], m = await mount([["portfolio-rwa-exposure", ""]]);
    const says = async (count) => { m.w.DefiRwaProvenance.setUsableRecords("portfolio-rwa-exposure", count); await m.settle(); return [own.summary_without_records, own.summary].map((s) => m.els[0].innerHTML.includes(s)).join(); };
    const none = await says(0), some = await says(2);
    check("banner: a module's own summary for no dated record is used exactly then", none === "true,false" && some === "false,true", [none, some]);
  }
  const dated = /Last reviewed 1 August 2026/, none = /No dated record published/, unknown = /Review date unavailable/;

  let t = await mount([["custody-por", ""]]);
  check("banner: written only once the count is known, so no date is shown and then taken back", t.els[0].innerHTML === "", t.els[0].innerHTML.slice(0, 200));
  t.w.DefiRwaProvenance.setUsableRecords("custody-por", 0); await t.settle();
  let h = t.els[0].innerHTML;
  check("banner: no dated record → says so, with no review date and no dataset number", none.test(h) && !dated.test(h) && !/dataset|2026/.test(h), h);
  check("banner: no dated record → still says what kind of data the page holds and where it comes from",
    h.includes(manifest.modules["custody-por"].summary) && h.includes(manifest.default.detail_without_records) &&
    /Sources:/.test(h) && !/at the review date/.test(h), h);
  t.w.DefiRwaProvenance.setUsableRecords("custody-por", 3); await t.settle();
  h = t.els[0].innerHTML;
  check("banner: dated records → review date and dataset again", dated.test(h) && /dataset 2026\.08/.test(h) && !none.test(h), h);
  t.w.DefiRwaProvenance.setUsableRecords("custody-por", null); await t.settle();
  check("banner: records that could not be read → date unavailable, not 'none published'", unknown.test(t.els[0].innerHTML) && !dated.test(t.els[0].innerHTML) && !none.test(t.els[0].innerHTML), t.els[0].innerHTML);

  t = await mount([["custody-por", ""]]); await t.domReady();
  check("banner: a module that never reports leaves a banner without a date", unknown.test(t.els[0].innerHTML) && !dated.test(t.els[0].innerHTML), t.els[0].innerHTML);

  t = await mount([["audit-toolkit", ""]]);
  check("banner: what a page's module reported can be asked for: nothing before, then the count, null when unreadable", (() => {
    const B = t.w.DefiRwaProvenance, seen = [B.usableRecords("custody-por")];
    for (const n of [0, 4, null, undefined]) { B.setUsableRecords("custody-por", n); seen.push(B.usableRecords("custody-por")); }
    return JSON.stringify(seen.map(String)) === '["undefined","0","4","null","null"]';
  })(), t.w.DefiRwaProvenance.usableRecords("custody-por"));
  // Every page whose records are undated says the same, whichever words it has for it.
  const every = Object.keys(manifest.modules);
  const all = await mount(every.map((k) => [k, ""]));
  every.forEach((k) => all.w.DefiRwaProvenance.setUsableRecords(k, 0)); await all.settle();
  const promises = all.els.map((e, i) => [every[i], e.innerHTML]).filter(([, h]) => !none.test(h) || dated.test(h) || /Each one appears here/.test(h));
  check("banner: without a dated record no page prints a review date or says that records appear on it", promises.length === 0, promises);
  check("banner: a page without words of its own says when a record will appear", /not read live\. A record will appear here once it has a review date and a source\./.test(all.els[every.indexOf("custody-por")].innerHTML));
  t.w.DefiRwaProvenance.setUsableRecords("audit-toolkit", 0); await t.settle();
  check("banner: above the export without a dated record: no review date, and the files give no score",
    none.test(t.els[0].innerHTML) && !dated.test(t.els[0].innerHTML) && /so the files give no score\./.test(t.els[0].innerHTML), t.els[0].innerHTML);

  // No page of the site is like this today, so the example is invented: a page that rests on no research record.
  manifest.modules["fixture-page"] = { summary: "Fixture page, not a live feed.", detail: "Fixture detail.", reviewed_at: "2026-08-01", sources: ["Fixture source"] };
  t = await mount([["fixture-page", undefined]]);
  check("banner: a page that does not depend on records keeps its review date", dated.test(t.els[0].innerHTML), t.els[0].innerHTML);
  t.w.DefiRwaProvenance.setUsableRecords("custody-por", 0); await t.settle();
  check("banner: a module mounted hidden on another page does not change that page's banner",
    dated.test(t.els[0].innerHTML) && t.els[0].getAttribute("data-usable-records") === null, t.els[0].innerHTML);

  t = await mount([["custody-por", ""], ["fixture-page", undefined]], { manifestOk: false }); await t.domReady();
  t.w.DefiRwaProvenance.setUsableRecords("custody-por", 0); await t.settle();
  check("banner: without the manifest every banner still renders, in the most cautious words and without a date", t.els.every((e) =>
    /class="defi-provenance"/.test(e.innerHTML) && /treat the figures as indicative/.test(e.innerHTML) && !dated.test(e.innerHTML)) &&
    none.test(t.els[0].innerHTML) && unknown.test(t.els[1].innerHTML), t.els.map((e) => e.innerHTML));
}

// --- no page may claim it verified something it only transcribed ------------
for (const f of rwaPages) {
  const s = fs.readFileSync(path.join(dashDir, f), "utf8");
  const subtitle = (s.match(/dashboard_subtitle:\s*(.*)/) || [])[1] || "";
  check(`${f}: subtitle does not claim first-hand verification`,
    !/\bverifies\b|\bwe verify\b|\bverified by us\b/i.test(subtitle), subtitle.slice(0, 90));
}

const porBadge = fs.readFileSync(path.join(root, "assets/js/custody-por.js"), "utf8");
check("custody PoR badge is labelled as issuer-attested, not platform-verified",
  porBadge.includes("Issuer-attested") && !/label:\s*"✓ Verified"/.test(porBadge), null);

// --- #129: overview, banner and export state the same, actual provenance ---
// Each figure on the asset-score, exposure and export pages has one
// provenance kind in the manifest. The three surfaces (page subtitle, banner
// text, export) must name the same sources, and "live" may appear only beside
// something actually fetched at view time.
{
  const KINDS = new Set(["live_third_party", "live_wallet", "curated", "derived", "demo"]);
  const readRel = (p) => fs.readFileSync(path.join(root, p), "utf8");
  const subtitleOf = (f) => ((readRel(f).match(/dashboard_subtitle:\s*(.*)/) || [])[1] || "");
  const entryText = (k) => { const e = manifest?.modules?.[k] || {}; return [e.summary, e.detail_without_records, e.detail, ...(e.sources || [])].filter(Boolean).join(" "); };
  for (const k of ["rwa-asset-score", "portfolio-rwa-exposure", "audit-toolkit"]) {
    const prov = manifest?.modules?.[k]?.provenance;
    check(`${k}: manifest lists a provenance kind per figure`, Array.isArray(prov) && prov.length > 0 &&
      prov.every((p) => p && typeof p.figure === "string" && KINDS.has(p.kind) && typeof p.source === "string"), prov);
  }

  // Asset score: TVL is a live third-party read; factors are curated records.
  const scoreSub = subtitleOf("dashboard/rwa-asset-score.html");
  const scoreBanner = entryText("rwa-asset-score");
  const scoreJs = readRel("assets/js/rwa-asset-score.js");
  const prov = manifest?.modules?.["rwa-asset-score"]?.provenance || [];
  const live = prov.find((p) => p.kind === "live_third_party");
  check("asset score: the live read is DeFiLlama in the manifest, subtitle, banner and export source",
    live && live.source === "DeFiLlama" && /DeFiLlama/.test(scoreSub) && /DeFiLlama/.test(scoreBanner) &&
    /FEED_SOURCE\s*=\s*"defillama:/.test(scoreJs) && /toReportResult[\s\S]*FEED_SOURCE/.test(scoreJs), { scoreSub });
  check("asset score: factors are described as research records on all three surfaces",
    /research records/.test(scoreSub) && /research records/.test(scoreBanner) && /"rwa-evidence"/.test(scoreJs));
  check("asset score: the banner no longer says nothing on the page is read live",
    !/Nothing on this page is read live/i.test(scoreBanner));
  check("asset score: the page shows the fetch time beside the live read",
    /live read from DeFiLlama\$\{feed\.as_of \? ", fetched "/.test(scoreJs) && /data-provenance="live_third_party"/.test(scoreJs));
  check("asset score: redemption and oracle are not described as derived from category or issuer",
    !/redemption pathways|issuer reputation/i.test(scoreSub + scoreBanner));

  // "live" only beside a named live source.
  const LIVE_OK = /DeFiLlama|wallet|third-party/i;
  for (const [label, text] of [["asset-score subtitle", scoreSub], ["asset-score banner", scoreBanner],
    ["exposure subtitle", subtitleOf("dashboard/portfolio-rwa-exposure.html")], ["exposure banner", entryText("portfolio-rwa-exposure")],
    ["export subtitle", subtitleOf("dashboard/audit-toolkit.html")], ["export banner", entryText("audit-toolkit")]]) {
    const bad = [...text.matchAll(/\blive\b/gi)].filter((m) => !LIVE_OK.test(text.slice(Math.max(0, m.index - 80), m.index + 80)));
    check(`${label}: "live" appears only beside a named live source`, bad.length === 0, text.slice(0, 160));
  }

  // Export: neutral name, nothing sent, one name on the site and one in the files.
  const toolkit = readRel("assets/js/rwa-audit-toolkit.js");
  const snapJs = readRel("assets/js/rwa-report-snapshot.js");
  const exportPage = readRel("dashboard/audit-toolkit.html");
  const exportSurfaces = [exportPage, toolkit, snapJs, entryText("audit-toolkit")].join("\n");
  check("export: not called an audit report or institutional anywhere it is shown",
    !/audit report|institutional|Audit &amp; Export|Audit & Export Toolkit/i.test(exportSurfaces.replace(/This is a research export, not an audit\.|It is a research export, not an audit\./g, "")));
  check(`export: the page, the menu and the home tile all call it '${EXPORT_NAME}'`,
    exportPage.includes(`\ntitle: ${EXPORT_NAME}\n`) && exportPage.includes(`\ndashboard_title: ${EXPORT_NAME}\n`) &&
    readRel("_data/nav.yml").includes(`{ id: audit-toolkit, label: ${EXPORT_NAME}, `) &&
    readRel("dashboard/index.html").includes(`<span class="defi-tile__name">${EXPORT_NAME}</span>`));
  check("export: the PDF title, the CSV header and the PDF and JSON file names all say 'RWA Research Export'",
    /title: "RWA Research Export"/.test(snapJs) && /# RWA Research Export · /.test(snapJs) &&
    (toolkit.match(/"RWA-Research-Export-" \+/g) || []).length === 2);
  // Said once, in the banner, which stands above everything else on the page.
  const PROMISE = /built in your browser|nothing is sent|not an audit/i;
  const exportEntry = manifest?.modules?.["audit-toolkit"] || {};
  check("export: the banner says that the files are built in the browser, nothing is sent and it is no audit",
    exportEntry.summary === "The files are built in your browser, and nothing is sent when you export. This is a research export, not an audit.", exportEntry.summary);
  check("export: and the page says it nowhere else",
    ![exportPage, toolkit, snapJs, exportEntry.detail, exportEntry.detail_without_records].some((t) => PROMISE.test(t)));
  check("export: no data-resale or Market Intelligence claim", !/resale|Market Intelligence/i.test(exportSurfaces));

  // "Nothing is sent" stays true: nothing in the site defines the export event hook.
  const jsDir = path.join(root, "assets/js");
  const definers = fs.readdirSync(jsDir).filter((f) => f.endsWith(".js"))
    .filter((f) => /logMarketEvent\s*=(?!=)|function\s+logMarketEvent\b/.test(fs.readFileSync(path.join(jsDir, f), "utf8")));
  check("no script defines window.logMarketEvent, so an export sends nothing (update the copy if that changes)", definers.length === 0, definers);

  // Exposure banner matches #122: the sample is never shown to a connected wallet.
  const expo = entryText("portfolio-rwa-exposure");
  check("exposure banner: sample only without a wallet; unpriced holdings excluded",
    /never shown the sample/.test(expo) && /unpriced/.test(expo) && !/clearly labelled representative portfolio/.test(expo));

  // The overview tiles say the same thing.
  const home = readRel("dashboard/index.html");
  check("dashboard home tiles: no FICO claim for RWA, export not called institutional",
    !/FICO for tokenized/.test(home) && !/institutional reports/.test(home) && home.includes(EXPORT_NAME));
}

// --- chatbot PDF methodology states the real provenance -------------------------------------
{
  const chat = fs.readFileSync(path.join(root, "assets/js/rwa-chatbot.js"), "utf8");
  check("chatbot PDF does not claim a curated issuer registry behind AI recommendations (none exists in the prompt)",
    !/curated 10-issuer registry/.test(chat) && /written by a language model/.test(chat) && /not DeFi Scoring ratings/.test(chat));
  check("chatbot PDF states the composite rule of the snapshot (observed modules only), not a fixed module list",
    !/available modules \(1, 3–8\)/.test(chat) && /modules that reported an observed score/.test(chat));
}

// #129: "live" appears only beside something actually fetched at view time (a DeFiLlama or
// wallet read), or in a "not a live …" disclaimer. Scans every RWA page and script.
{
  const files = fs.readdirSync(path.join(root, "dashboard")).filter((f) => /^(rwa|custody-por|legal-compliance|liquidity-redemption|oracle-integrity|yield-risk-adjusted|issuer-due-diligence|portfolio-aggregate)/.test(f))
    .map((f) => path.join("dashboard", f))
    .concat(fs.readdirSync(path.join(root, "assets/js")).filter((f) => /^rwa.*\.js$/.test(f)).map((f) => path.join("assets/js", f)));
  const bad = [];
  for (const f of files) {
    const t = fs.readFileSync(path.join(root, f), "utf8");
    for (const m of t.matchAll(/\blive\b/gi)) {
      const ctx = t.slice(Math.max(0, m.index - 80), m.index + 80);
      if (/aria-live|live_third_party|live_wallet|live third-party read|DeFiLlama|wallet|not a live|not live|not read live|for a live (feed|verification)|from a live feed/i.test(ctx)) continue;
      bad.push(f + ": …" + ctx.replace(/\s+/g, " ").trim() + "…");
    }
  }
  check(`"live" only beside a DeFiLlama/wallet read or a "not a live" disclaimer (${files.length} RWA files)`, bad.length === 0, bad);
}

// --- the same wiring on the generated HTML (#79) ---------------------------
// What is served, not the template: a layout that drops the banner mount or
// the script tag, or a page whose permalink moves, passes the source checks
// above. RWA pages are discovered from the build the same way: any built
// dashboard page that loads a curated-dossier module.
{
  const site = await builtSite();
  try {
    const builtRwa = site.html().filter((f) => f.startsWith("dashboard/") &&
      CURATED_MODULE_JS.some((m) => site.read(f).includes(`/assets/js/${m}`)));
    check("generated: every RWA source page is served as an RWA page", builtRwa.length === rwaPages.length, { built: builtRwa, source: rwaPages });
    const noBanner = [], noScript = [], badKey = [], claimsVerify = [], noSubtitle = [];
    for (const f of builtRwa) {
      const h = site.read(f);
      const m = h.match(/data-rwa-provenance="([a-z0-9-]+)"/);
      if (!m) noBanner.push(f); else if (!manifest?.modules?.[m[1]]) badKey.push(`${f}: ${m[1]}`);
      if (!/<script[^>]+src="[^"]*\/assets\/js\/rwa-provenance\.js/.test(h)) noScript.push(f);
      // The topbar renders dashboard_subtitle as the <p> after the page's <h1>.
      const subtitle = (h.match(/<div class="defi-content">\s*<p class="defi-subtitle">([\s\S]*?)<\/p>/) || [])[1];
      if (subtitle === undefined) noSubtitle.push(f);
      else if (/\bverifies\b|\bwe verify\b|\bverified by us\b/i.test(subtitle)) claimsVerify.push(f);
    }
    check("generated: every RWA page mounts a provenance banner", noBanner.length === 0, noBanner);
    check("generated: every RWA page loads rwa-provenance.js with a script tag", noScript.length === 0, noScript);
    check("generated: every banner key exists in the manifest", badKey.length === 0, badKey);
    check("generated: every RWA page renders its subtitle (so the next check reads something)", noSubtitle.length === 0, noSubtitle);
    check("generated: no RWA page subtitle claims first-hand verification", claimsVerify.length === 0, claimsVerify);
    const page = site.read("dashboard/audit-toolkit/index.html");
    const names = [/<title>([^<]*?) — DeFi Scoring<\/title>/, /<h1>([^<]*)<\/h1>/, /class="defi-breadcrumb__page">([^<]*)</,
      /<a [^>]*href="[^"]*\/dashboard\/audit-toolkit\/"[^>]*>[\s\S]*?<span>([^<]*)<\/span>/].map((re) => (page.match(re) || [])[1]);
    check("generated: the export page has one name in the tab, the heading, the breadcrumb and the menu", names.length === 4 && names.every((n) => n === EXPORT_NAME), names);
    check("generated: the provenance manifest is published byte for byte",
      site.exists("assets/data/rwa-provenance.json") && site.read("assets/data/rwa-provenance.json") === raw, null);
  } finally { site.cleanup(); }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
