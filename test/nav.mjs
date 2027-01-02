// Sidebar integrity.
//
// The nav is the map of the product. Two things must hold: every item points
// at a page that exists, and the RWA group contains exactly the curated-dossier
// pages — because that grouping is what tells a reader, before they click,
// which figures are live and which are research.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const nav = fs.readFileSync(path.join(root, "_data/nav.yml"), "utf8");

// Minimal parse: every `{ id: …, path: …, match: … }` item line, with an
// optional `flag: …` between path and match.
const parseItems = (text) =>
  [...text.matchAll(/\{\s*id:\s*([\w-]+).*?path:\s*(\S+?),.*?match:\s*([\w-]+)\s*\}/g)]
    .map((m) => ({ id: m[1], path: m[2], match: m[3], flag: (m[0].match(/\bflag:\s*([\w-]+)/) || [])[1] || null }));
const items = parseItems(nav);
check("nav parses into items", items.length >= 20, items.length);

// The same file as the build reads it. In a `{ … }` line a comma ends the
// value, so an unquoted label with a comma in it is cut there and its tail
// becomes a key of its own: "Wallets, Billing & API" showed as "Wallets".
const ITEM_KEYS = new Set(["id", "label", "path", "icon", "flag", "match"]);
const strayKeys = (text) => yaml.load(text).groups.flatMap((g) => g.items.flatMap((it) =>
  Object.keys(it).filter((k) => !ITEM_KEYS.has(k)).map((k) => `${it.id}: ${k}`)));
const parsed = yaml.load(nav).groups.flatMap((g) => g.items);
check("every nav item has only the keys the sidebar reads", strayKeys(nav).length === 0, strayKeys(nav));
check("every nav item has a label, a path and an icon in words",
  parsed.length === items.length && parsed.every((it) => ["label", "path", "icon"].every((k) => typeof it[k] === "string" && it[k].trim())),
  parsed.filter((it) => !["label", "path", "icon"].every((k) => typeof it[k] === "string" && it[k].trim())));
check("the stray-key check catches a label cut at its comma",
  JSON.stringify(strayKeys("groups: [{ items: [{ id: x, label: Wallets, Billing & API, path: /x/, icon: wallet, match: x }] }]")) === '["x: Billing & API"]' &&
  strayKeys('groups: [{ items: [{ id: x, label: "Wallets, Billing & API", path: /x/, icon: wallet, match: x }] }]').length === 0, null);

// Build the set of permalinks the site actually serves.
const dashDir = path.join(root, "dashboard");
const permalinks = new Set();
const pageByPermalink = new Map();
for (const f of fs.readdirSync(dashDir)) {
  if (!f.endsWith(".html") && !f.endsWith(".md")) continue;
  const s = fs.readFileSync(path.join(dashDir, f), "utf8");
  const m = s.match(/^permalink:\s*(\S+)/m);
  if (m) { permalinks.add(m[1]); pageByPermalink.set(m[1], s); }
}
permalinks.add("/dashboard/");           // dashboard/index.html
["/pricing/", "/account/", "/account/privacy/"].forEach((p) => permalinks.add(p));
// Research pages (#136) are served from research/**/index.html when present.
function walkPermalinks(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { walkPermalinks(full); continue; }
    if (!/\.(html|md)$/.test(e.name)) continue;
    const s = fs.readFileSync(full, "utf8");
    const m = s.match(/^permalink:\s*(\S+)/m);
    if (m) { permalinks.add(m[1]); pageByPermalink.set(m[1], s); }
  }
}
walkPermalinks(path.join(root, "research"));

const config = fs.readFileSync(path.join(root, "_config.yml"), "utf8");
const configFlag = (name) => (config.match(new RegExp("^" + name + ":\\s*(\\S+)", "m")) || [])[1];

for (const it of items) {
  if (!it.flag) {
    check(`nav item '${it.id}' points at a page that exists`, permalinks.has(it.path), it);
    continue;
  }
  // A flagged item may point at a page that is not on this branch yet, but
  // only while its flag is off: the flag gates the link, never a dead end.
  const value = configFlag(it.flag);
  check(`flagged nav item '${it.id}': _config.yml declares ${it.flag} as a boolean`,
    value === "true" || value === "false", { flag: it.flag, value });
  check(`flagged nav item '${it.id}' points at a page that exists, or its flag is off`,
    permalinks.has(it.path) || value === "false", { ...it, value });
}

// The sidebar and the breadcrumb must both honour `flag:`. Without the guard
// a flagged item renders unconditionally, which is the dead link the flag
// exists to prevent.
{
  const sb = fs.readFileSync(path.join(root, "_includes/dashboard/sidebar.html"), "utf8");
  const wb = fs.readFileSync(path.join(root, "_includes/dashboard/wallet-bar.html"), "utf8");
  const guard = /\{%-?\s*if item\.flag and site\[item\.flag\] != true\s*-?%\}\s*\{%-?\s*continue\s*-?%\}/g;
  const sbLoops = (sb.match(/\{%-?\s*for item in group\.items\s*-?%\}/g) || []).length;
  const sbGuards = (sb.match(guard) || []).length;
  check("sidebar skips flagged-off items in every item loop", sbLoops > 0 && sbGuards === sbLoops, { sbLoops, sbGuards });
  check("sidebar skips a group whose items are all flagged off",
    /\{%-?\s*if group_visible == 0\s*-?%\}\s*\{%-?\s*continue\s*-?%\}/.test(sb), null);
  const wbLoops = (wb.match(/\{%-?\s*for item in group\.items\s*-?%\}/g) || []).length;
  const wbGuards = (wb.match(guard) || []).length;
  check("breadcrumb skips flagged-off items", wbLoops > 0 && wbGuards === wbLoops, { wbLoops, wbGuards });
}

// Operator pages stay out of public navigation (#135). The marker is the
// page's own `audience: admin` front matter, not its prose.
const frontMatter = (s) => (s.match(/^---\n([\s\S]*?)\n---/) || [])[1] || "";
const isAdminPage = (s) => /^audience:\s*admin\s*$/m.test(frontMatter(s || ""));
const adminTargets = (navItems) =>
  navItems.filter((it) => isAdminPage(pageByPermalink.get(it.path))).map((it) => it.path);
check("no nav item targets a page marked audience: admin",
  adminTargets(items).length === 0, adminTargets(items));
// The check above must be able to fail: the telemetry page is marked, and a
// nav line pointing at it is caught.
const telemetry = fs.readFileSync(path.join(dashDir, "market-intel.html"), "utf8");
check("dashboard/market-intel.html is marked audience: admin", isAdminPage(telemetry), null);
check("the audience check catches an operator page added to the nav",
  adminTargets(parseItems("{ id: x, label: X, path: /dashboard/market-intel/, icon: radio, match: intel }")).length === 1,
  null);
check("nav.yml has no item for /dashboard/market-intel/ and no 'Live Market Data' label",
  !items.some((it) => it.path === "/dashboard/market-intel/") && !/Live Market Data/i.test(nav), null);
check("the telemetry page is titled Usage telemetry, not market data",
  /^dashboard_title:\s*Usage telemetry\s*$/m.test(telemetry) &&
  /^title:\s*Usage telemetry/m.test(telemetry) &&
  /^crumb_page:\s*Usage telemetry\s*$/m.test(telemetry) &&
  !/market (data|intelligence)/i.test(frontMatter(telemetry)), null);
{
  const body = telemetry.slice(telemetry.indexOf("\n---", 4) + 4);
  const iAdmin = body.indexOf('href="/admin/"');
  const iToken = body.indexOf('id="intel-admin-token"');
  const iFirstControl = body.search(/<(input|select|button|textarea)\b/);
  check("the telemetry page explains itself and links to /admin/ before any credential field",
    iAdmin !== -1 && iToken !== -1 && iAdmin < iToken && iAdmin < iFirstControl, { iAdmin, iToken, iFirstControl });
}
{
  const admin = fs.readFileSync(path.join(root, "admin/index.html"), "utf8");
  const iLink = admin.indexOf('href="/dashboard/market-intel/"');
  const iPanels = admin.indexOf('class="ds-admin__panel');
  check("the admin console links to the telemetry page from inside a gated panel",
    iLink !== -1 && iPanels !== -1 && iLink > iPanels, { iLink, iPanels });
  const secrets = fs.readFileSync(path.join(root, "SECRETS.md"), "utf8");
  const line = secrets.split("\n").find((l) => l.includes("dashboard/market-intel.html")) || "";
  check("SECRETS.md and the telemetry page agree the token is kept in sessionStorage",
    fs.readFileSync(path.join(root, "assets/js/market-intel.js"), "utf8").includes("sessionStorage.setItem") && /sessionStorage/.test(line) && !/localStorage/.test(line), line);
}

// Section tags must line up, or the active item never highlights.
const sections = new Map();
for (const f of fs.readdirSync(dashDir)) {
  if (!f.endsWith(".html")) continue;
  const s = fs.readFileSync(path.join(dashDir, f), "utf8");
  const perma = (s.match(/^permalink:\s*(\S+)/m) || [])[1];
  const sec = (s.match(/^dashboard_section:\s*(\S+)/m) || [])[1];
  if (perma && sec) sections.set(perma, sec);
}
for (const it of items) {
  if (!sections.has(it.path)) continue;
  check(`nav '${it.id}' match tag agrees with the page's dashboard_section`,
    sections.get(it.path) === it.match, { nav: it.match, page: sections.get(it.path) });
}

// The RWA group must hold exactly the curated pages. A curated page filed
// elsewhere would read as live data.
const rwaGroup = nav.slice(nav.indexOf("id: rwa\n"), nav.indexOf("id: reference"));
const CURATED_JS = [
  "rwa-asset-score.js", "issuer-due-diligence.js", "custody-por.js",
  "oracle-integrity.js", "liquidity-redemption.js", "legal-compliance.js",
  "portfolio-rwa-exposure.js", "yield-risk-adjusted.js", "rwa-audit-toolkit.js",
];
for (const f of fs.readdirSync(dashDir)) {
  if (!f.endsWith(".html")) continue;
  const s = fs.readFileSync(path.join(dashDir, f), "utf8");
  const perma = (s.match(/^permalink:\s*(\S+)/m) || [])[1];
  if (!perma) continue;
  const curated = CURATED_JS.some((m) => s.includes(m));
  if (curated) {
    check(`curated page ${f} is filed under RWA Research`, rwaGroup.includes(perma), perma);
  }
}

// The caption is the same claim the grouping makes, said out loud. It must
// exist, and — because `.defi-sidebar__group-title` is `display: contents` —
// it must render inside `.defi-sidebar__group-items` rather than in the summary
// row, where it would become a third flex child between label and chevron.
check("RWA group carries the curated-dossier caption",
  /^\s*caption:\s*Curated dossiers · records under review\s*$/m.test(rwaGroup), null);

const sidebar = fs.readFileSync(path.join(root, "_includes/dashboard/sidebar.html"), "utf8");
const iCaption = sidebar.indexOf("defi-sidebar__group-caption");
check("sidebar renders group.caption", iCaption !== -1, null);
check("caption renders inside .defi-sidebar__group-items, not the summary row",
  iCaption > sidebar.indexOf('class="defi-sidebar__group-items"') &&
  iCaption > sidebar.indexOf("</summary>"), { iCaption });

// The footer names the chains a score reads. The names come from _config.yml,
// never typed here, and nothing beside them looks like a choice of chain.
{
  const footer = sidebar.slice(sidebar.indexOf('class="defi-sidebar__footer"')).replace(/\{%-?\s*comment[\s\S]*?endcomment\s*-?%\}/g, "");
  const typed = yaml.load(config).defi.scored_chains.filter((name) => footer.includes(name));
  check("sidebar footer names the scored chains from site.defi.scored_chains",
    /class="defi-sidebar__scope">Scores read \{% for chain in site\.defi\.scored_chains %\}.*\{\{ chain \}\}\{% endfor %\}\.<\/p>/.test(footer) &&
    typed.length === 0 && !/Scores read \d+ chain/.test(footer), typed);
  check("sidebar footer has no chain buttons", !/<button|data-defi-chain/.test(footer), null);
}

// The open page is marked for a screen reader too, in both item loops: "page"
// on its own item, "true" on the section of a page below it.
check("sidebar sets aria-current on the open page in every item loop",
  (sidebar.match(/\{% if item\.path == page\.url %\} aria-current="page"\{% elsif item\.match == sec %\} aria-current="true"\{% endif %\}>/g) || []).length === 2, null);

// A page has one name: the same in the sidebar, the browser tab and the
// heading. Where the sidebar is too narrow for the heading, its short form is
// listed here, so that a second name is a decision and not an accident.
const SHORT_LABELS = {
  "/dashboard/approvals/": ["Token Approvals", "Token Approvals Checker"],
  "/dashboard/portfolio-rwa-exposure/": ["Portfolio RWA Exposure", "Portfolio RWA Exposure Aggregator"],
  "/dashboard/issuer-due-diligence/": ["Issuer Due Diligence", "Issuer & Protocol Due Diligence"],
  "/dashboard/custody-por/": ["Custody & PoR", "Custody & Proof-of-Reserves"],
  "/dashboard/legal-compliance/": ["Issuer Structure", "Issuer Structure and Transfer Rules"],
  "/dashboard/liquidity-redemption/": ["Liquidity & Redemption", "Liquidity & Redemption Risk"],
  "/dashboard/yield-risk-adjusted/": ["Yield & Risk-Adjusted", "Yield & Risk-Adjusted Performance"],
};
{
  const names = (s) => {
    const fm = yaml.load(frontMatter(s));
    return { heading: fm.dashboard_title, tab: String(fm.title || "").replace(/ [–—] DeFi Scoring$/, "") };
  };
  const wrong = (it, page, short) => {
    const { heading, tab } = names(page);
    const out = [];
    if (tab !== heading) out.push(`tab "${tab}", heading "${heading}"`);
    if (it.label !== heading && !(short && short[0] === it.label && short[1] === heading)) out.push(`sidebar "${it.label}", heading "${heading}"`);
    return out;
  };
  const inDash = new Map(fs.readdirSync(dashDir).filter((f) => f.endsWith(".html")).map((f) => fs.readFileSync(path.join(dashDir, f), "utf8")).map((s) => [yaml.load(frontMatter(s)).permalink, s]));
  const named = parsed.filter((it) => inDash.has(it.path));
  const bad = named.flatMap((it) => wrong(it, inDash.get(it.path), SHORT_LABELS[it.path]).map((w) => it.path + ": " + w));
  check("each dashboard page has one name in the sidebar, the tab and the heading, or a listed short label", named.length >= 25 && bad.length === 0, { named: named.length, bad });
  const idle = Object.entries(SHORT_LABELS).filter(([p, [label, heading]]) => label === heading || !named.some((it) => it.path === p && it.label === label && names(inDash.get(p)).heading === heading)).map(([p]) => p);
  check("the list of short labels names only labels in use", idle.length === 0, idle);
  const sample = "---\ntitle: Overview\ndashboard_title: Overview\n---\n";
  check("the name check catches a page with two names",
    wrong({ label: "Dashboard" }, sample).length === 1 && wrong({ label: "Overview" }, sample).length === 0 && wrong({ label: "Overview" }, sample.replace("title: Overview", "title: Home")).length === 1, null);
}

// Report an Issue is a support affordance, not a daily destination.
const accountGroup = nav.slice(nav.indexOf("id: account\n    label: Account"));
check("Report an Issue sits in the Account group, last",
  accountGroup.includes("/dashboard/report-issue/") &&
  accountGroup.trimEnd().endsWith("match: report }"), null);

// Content pages that share layout: default must inherit the dark theme.
// Without class="ds-body" they render light text on a white browser default.
const defaultLayout = fs.readFileSync(path.join(root, "_layouts/default.html"), "utf8");
check("default layout applies ds-body (dark theme + Inter)",
  /<body\s+class="ds-body">/.test(defaultLayout), null);
check("default layout loads Inter + JetBrains Mono",
  /fonts\.googleapis\.com\/css2\?family=Inter/.test(defaultLayout), null);
check("default layout does not double-include the site footer in itself only once",
  (defaultLayout.match(/include site-footer\.html/g) || []).length === 1, null);

const footerPages = [
  "privacy.md", "terms.md", "disclaimer.md", "api.md", "methodology.md",
];
for (const f of footerPages) {
  const s = fs.readFileSync(path.join(root, f), "utf8");
  check(`${f} does not double-include the site footer`,
    !/\{\%\s*include site-footer\.html\s*\%\}/.test(s), f);
  check(`${f} uses the shared legal-page wrapper`,
    /class="legal-page"/.test(s), f);
}

// ---- Every route is reachable, or unlinked on purpose (#536) ----
// Each non-admin page under dashboard/ and research/ is a sidebar item, or is
// listed here with why it is not and which source file links to it. The
// linking file is checked, so an entry cannot outlive the link it names. A
// route with no linking file says so and how a reader arrives (a shared link,
// a notification); docs/navigation-map.md lists those as open gaps.
const UNLINKED = {
  "/dashboard/client-reports/": { reason: "client reports: opened from the Reports page once client_books is on (#779)", from: ["dashboard/reports.html"] },
  "/dashboard/report-periods/": { reason: "compares saved reports: opened from the Reports page (#782)", from: ["dashboard/reports.html"] },
  "/dashboard/exports/": { reason: "saved exports: its routes answer only once REPORT_RECORDS_ENABLED is set, so nothing links to it until then (#234)", from: [] },
  "/dashboard/market-intel/": { reason: "usage telemetry, linked from the wallet bar's operator entry, not a reader task", from: ["_includes/dashboard/wallet-bar.html"] },
  "/dashboard/states-gallery/": { reason: "design review gallery of #138 states; noindex, never in the sidebar", from: [] },
  "/research/asset/": { reason: "subject page: needs an asset, so it is opened from the subject search, the asset index, a comparison, a watchlist or a portfolio", from: ["assets/js/subject-search.js", "assets/js/research-index.js", "assets/js/research-compare.js", "assets/js/asset-watchlist-page.js", "assets/js/portfolio-analysis.js"] },
  "/research/compare/": { reason: "needs assets to compare: opened from the asset index's compare tray, an asset page, or the section nav while two or more are picked", from: ["assets/js/research-index.js", "assets/js/research-asset.js", "_includes/research-nav.html"] },
  "/research/rating/": { reason: "rating permalink: opened from a rating citation", from: ["assets/js/rating-citation.js"] },
  "/research/alerts/": { reason: "alert inbox: off with the alert service; opened from the threshold rule page", from: ["assets/js/threshold-rule.js"] },
  "/research/alerts/rule/": { reason: "threshold rule setup: opened from a watchlist item or a portfolio row", from: ["assets/js/asset-watchlist-page.js", "assets/js/portfolio-analysis.js"] },
  "/research/portfolio/": { reason: "needs a portfolio id, so a sidebar entry would open an empty page; opened from a saved view or an alert set on it", from: ["assets/js/view-state.js", "assets/js/threshold-rule.js"] },
  "/research/portfolio/import/": { reason: "import preview: needs a portfolio id, opened from that portfolio", from: ["research/portfolio/index.html", "dashboard/portfolios.html"] },
  "/research/review/incident/": { reason: "reviewer view: needs an incident id and the reviewer role; reached by a shared link until an incident queue page exists (#232)", from: [] },
  "/research/review/report/": { reason: "report record: needs a report id; reached by a shared link until a report list or review queue page exists (#234, #235)", from: [] },
  "/research/dependencies/": { reason: "recorded-dependency explorer: noindex, its API routes are not served yet, so nothing links to it until they are (#518)", from: [] },
};
{
  const navPaths = new Set(items.map((it) => it.path));
  const routes = [...permalinks].filter((p) => (p.startsWith("/dashboard/") || p.startsWith("/research/")) && pageByPermalink.has(p) && !isAdminPage(pageByPermalink.get(p)));
  const missing = routes.filter((p) => !navPaths.has(p) && !UNLINKED[p]);
  check("every non-admin dashboard and research route is in the sidebar or listed as unlinked with a reason (#536)", missing.length === 0, missing);
  const stale = Object.keys(UNLINKED).filter((p) => !permalinks.has(p) || navPaths.has(p));
  check("the unlinked register names only real routes that are not in the sidebar", stale.length === 0, stale);
  const badFrom = [];
  for (const [p, e] of Object.entries(UNLINKED)) {
    if (!e.reason || e.reason.length < 20) badFrom.push(p + ": no reason");
    for (const f of e.from) {
      const full = path.join(root, f);
      if (!fs.existsSync(full) || !fs.readFileSync(full, "utf8").includes(p)) badFrom.push(p + " not linked from " + f);
    }
  }
  check("each unlinked route has a reason, and every file it names really links to it", badFrom.length === 0, badFrom);
  // The written map (#536) covers the same routes: one inventory row each.
  const map = fs.readFileSync(path.join(root, "docs/navigation-map.md"), "utf8");
  const rows = new Set([...map.matchAll(/^\| `(\/[^`]*)` \|/gm)].map((m) => m[1]));
  const researchRoutes = [...permalinks].filter((p) => p.startsWith("/research/"));
  const unmapped = routes.filter((p) => !rows.has(p)), gone = [...rows].filter((p) => /^\/(dashboard|research)\//.test(p) && !permalinks.has(p));
  check("docs/navigation-map.md has an inventory row for every non-admin route, and none for a route that is gone", unmapped.length === 0 && gone.length === 0, { unmapped, gone });
  // One breadcrumb component on every research page (#536).
  const noCrumbs = researchRoutes.filter((p) => (pageByPermalink.get(p).match(/\{% include research-crumbs\.html /g) || []).length !== 1 || /class="rs-crumbs"/.test(pageByPermalink.get(p)));
  check("every research page renders the shared breadcrumb and no hand-written one", researchRoutes.length >= 14 && noCrumbs.length === 0, noCrumbs);
  // One section nav right under it, marking the page the reader is on (#536).
  const NAV_OF = { "/research/": "index", "/research/changelog/": "changelog", "/research/compare/": "compare" };
  const noNav = researchRoutes.filter((p) => {
    const cur = NAV_OF[p] ? ` current="${NAV_OF[p]}"` : "", src = pageByPermalink.get(p);
    return (src.match(/research-nav\.html/g) || []).length !== 1 || !new RegExp(`\\{% include research-crumbs\\.html [^\\n]*%\\}\\n *\\{% include research-nav\\.html${cur} %\\}\\n`).test(src);
  });
  check("every research page renders the shared section nav once, under the breadcrumb, and only a listed page is marked current", noNav.length === 0, noNav);
  // It lists pages that have something to show without choosing a subject; the map says when others join.
  const section = fs.readFileSync(path.join(root, "_includes/research-nav.html"), "utf8");
  const listed = [...section.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
  check("the section nav lists the asset index and the changelog, and the comparison only hidden until there is one", listed.join() === Object.keys(NAV_OF).join() && (section.match(/<a [^>]*>/g) || []).filter((a) => /\shidden>/.test(a)).join() === '<a href="/research/compare/" data-nav="compare" hidden>', listed);
  const said = (map.match(/^## Section nav\n[\s\S]*?(?=^## )/m) || [""])[0];
  check("docs/navigation-map.md describes the section nav with the same pages", said !== "" && [...said.matchAll(/^\| `(\/research\/[^`]*)` \|/gm)].map((m) => m[1]).join() === listed.join(), said);
  // The portfolio pages point to the list of portfolios only when it is built.
  const toList = ["/research/portfolio/", "/research/portfolio/import/"].filter((p) => (pageByPermalink.get(p).match(/\/dashboard\/portfolios\//g) || []).length !== 1 ||
    !pageByPermalink.get(p).includes('{% if site.portfolios_page %} data-portfolios="/dashboard/portfolios/"{% endif %}>'));
  check("the portfolio and import pages name the list of portfolios only behind portfolios_page", permalinks.has("/dashboard/portfolios/") && toList.length === 0, toList);
  const layouts = ["_layouts/default.html", "_layouts/dashboard.html"].filter((f) => (fs.readFileSync(path.join(root, f), "utf8").match(/include subject-search\.html/g) || []).length !== 1);
  check("both layouts include the subject search once, and it renders only behind research_entry",
    layouts.length === 0 && /\{%-? if site\.research_entry %\}[\s\S]*<form[\s\S]*\{%-? endif %\}\s*$/.test(fs.readFileSync(path.join(root, "_includes/subject-search.html"), "utf8")), layouts);
  // One search on a page: only the index leaves the bar out, because it has a field of its own.
  const withoutBar = [...pageByPermalink].filter(([, t]) => /^subject_search: false$/m.test(t)), index = pageByPermalink.get("/research/");
  check("only the asset index leaves the subject search out, and it has its own search field", withoutBar.map(([p]) => p).join() === "/research/" && (index.match(/<input[^>]*type="search"/g) || []).length === 1 &&
    /unless page\.subject_search == false/.test(fs.readFileSync(path.join(root, "_includes/subject-search.html"), "utf8")), withoutBar.map(([p]) => p));
  const unflagged = items.filter((it) => it.path.startsWith("/research/") && it.flag !== "research_entry");
  check("research sidebar entries are hidden while their screens are on demo data", unflagged.length === 0, unflagged);
  const directOnly = Object.entries(UNLINKED).filter(([, e]) => !e.from.length).map(([p]) => p);
  console.log("      reached only by direct link (open gaps, docs/navigation-map.md): " + directOnly.join(", "));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
