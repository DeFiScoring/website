// The Pages build (scripts/build-site.mjs): what it must produce, what it
// must never publish, and proof that the parity check (scripts/parity.mjs)
// is strict enough to notice a real difference.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { Liquid } from "liquidjs";
import { build, renderMarkdown, releaseIdentity, checkPublishManifest, outputProblem, mergeConfig, loadConfig, cliOptions } from "../scripts/build-site.mjs";
import { compare, normalise, REQUIRED_ROUTES } from "../scripts/parity.mjs";
import { checkVendor, checkSite, inlineCode, outsideScripts } from "../scripts/vendor-assets.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "site-build-"));
const OUT = path.join(TMP, "site");
const DIST = OUT;
const cleanup = () => fs.rmSync(TMP, { recursive: true, force: true });
process.once("exit", cleanup);

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const exists = (p) => fs.existsSync(path.join(DIST, p));
const read = (p) => fs.readFileSync(path.join(DIST, p), "utf8");

// Every route the site serves. Adding a page means adding it here, which is
// the point: a page that silently stops being built fails this list.
const DASHBOARD = ["", "alerts", "approvals", "audit-toolkit", "audits", "custody-por", "issuer-due-diligence",
  "legal-compliance", "liquidity-redemption", "market-intel", "oracle-integrity", "portfolio",
  "portfolio-rwa-exposure", "portfolios", "report-issue", "reports", "research-assistant", "risk-chatbot", "risk-profiler", "rwa-asset-score", "rwa-chatbot",
  "scanner", "score", "settings", "states-gallery", "watchlist", "workspace", "yield-risk-adjusted", "inbox", "dossiers", "flows", "stress-lab", "analysis", "usage", "exports", "client-reports", "report-periods"];
const PUBLIC = ["", "account", "account/privacy", "admin", "admin/incidents", "admin/models", "admin/nodes", "admin/review-incidents", "admin/review-queue", "admin/universe", "api", "api/migration", "audits", "badge", "disclaimer",
  "methodology/capitalization", "methodology/corrections", "methodology/inclusion-policy",
  "methodology", "methodology/history", "methodology/validation", "methodology/models", "methodology/models/derivative-positions", "methodology/models/native-crypto", "methodology/models/nft-collection", "methodology/models/protocol-safety", "methodology/models/protocol-token", "methodology/models/rwa", "methodology/models/stablecoin-algorithmic", "methodology/models/stablecoin-crypto", "methodology/models/stablecoin-fiat", "methodology/models/wallet-credit", "methodology/models/wallet-health-legacy",
  "pricing", "privacy", "terms", "trust", "trust/shared-report",
  "research", "research/alerts/rule", "research/asset", "research/changelog", "research/compare", "research/dependencies",
  "research/portfolio", "research/portfolio/import", "research/rating", "research/review/incident",
  "research/review/report", "research/review/verify", "research/views", "research/watchlists"];
const AUDITS = ["aave-v3-openzeppelin", "aave-v3-trail-of-bits", "compound-v3-chainsecurity",
  "compound-v3-openzeppelin", "uniswap-v3-abdk", "uniswap-v3-trail-of-bits"];
const FILES = ["404.html", "robots.txt", "sitemap.xml", "feed.xml", "release.json", "_worker.js",
  "assets/favicon/site.webmanifest"];

(async () => {
  try {
  delete process.env.RELEASE_SHA; delete process.env.RELEASE_HEAD_SHA;
  process.env.GITHUB_SHA = "0123456789abcdef0123456789abcdef01234567";
  await build({ out: OUT, time: "2026-12-08T00:00:00Z" });

  // ---- route manifest
  check("37 dashboard pages are built", DASHBOARD.length === 37 && DASHBOARD.every((d) => exists(`dashboard/${d ? d + "/" : ""}index.html`)),
    DASHBOARD.filter((d) => !exists(`dashboard/${d ? d + "/" : ""}index.html`)));
  check("every public page is built", PUBLIC.every((p) => exists(`${p ? p + "/" : ""}index.html`)),
    PUBLIC.filter((p) => !exists(`${p ? p + "/" : ""}index.html`)));
  check("every audit report page is built", AUDITS.every((a) => exists(`audits/${a}/index.html`)),
    AUDITS.filter((a) => !exists(`audits/${a}/index.html`)));
  check("feed, sitemap, robots, 404, manifest, release stamp and router are built", FILES.every(exists), FILES.filter((f) => !exists(f)));
  // #1036: the dashboard layout appends the brand, so a title that already
  // ended in it was announced as "Reports – DeFi Scoring — DeFi Scoring".
  const doubled = fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith(".html"))
    .filter((f) => /<title>[^<]*DeFi Scoring[^<]*DeFi Scoring[^<]*<\/title>/.test(read(f)));
  check("no page title names the brand twice", doubled.length === 0, doubled);
  const built = fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith("index.html")).length;
  check("no page exists that the manifest does not list", built === DASHBOARD.length + PUBLIC.length + AUDITS.length,
    { built, listed: DASHBOARD.length + PUBLIC.length + AUDITS.length });

  // ---- never published
  const NEVER = ["SECRETS.md", "threat_model.md", "AUDIT.md", "CLAUDE.md", "CHANGELOG.md", "package.json", "package-lock.json",
    "docs", "scripts", "test", "worker", "migrations", "functions-src", "wrangler.jsonc", "wrangler.analysis-workflow.jsonc", "_config.yml",
    "Gemfile", "Gemfile.lock", ".github", "node_modules", "_site", "README.md", "replit.md", "_data", "_includes", "_layouts",
    "_changelog",  // per-PR changelog notes (#598)
    "release"];    // the deploy gate's evidence (#550)
  check("no internal file or directory reaches the output", NEVER.every((p) => !exists(p)), NEVER.filter(exists));
  // The file is committed only once production is migrated, so the check above
  // proves nothing before then; without the exclusion the first commit that
  // carries it fails the publish manifest, and no deploy can run.
  check("release/ (d1-evidence.json, #550) is excluded from the site build", loadConfig().exclude.includes("release"), loadConfig().exclude);
  const stray = fs.readdirSync(DIST, { recursive: true }).filter((f) => /\.(md|py|sh|ya?ml|toml|lock|mjs)$/.test(f));
  check("no source-type file anywhere in the output", stray.length === 0, stray.slice(0, 10));

  // ---- page metadata
  const noRobots = DASHBOARD.filter((d) => !/<meta name="robots" content="noindex, nofollow">/.test(read(`dashboard/${d ? d + "/" : ""}index.html`)));
  check("every dashboard page is noindex", noRobots.length === 0, noRobots);
  check("public pages are indexable", !/name="robots" content="noindex/.test(read("pricing/index.html")));
  const sitemap = read("sitemap.xml");
  check("the sitemap lists public pages and audits, never the dashboard, admin or internal docs",
    sitemap.includes("<loc>https://defiscoring.com/pricing/</loc>") && sitemap.includes("/audits/aave-v3-openzeppelin/") &&
      !sitemap.includes("/dashboard/") && !sitemap.includes("/admin/") && !sitemap.includes("/docs/"), sitemap.slice(0, 300));
  check("the sitemap template skips /docs/, which the Pages build does not publish",
    fs.readFileSync(new URL("../sitemap.xml", import.meta.url), "utf8").includes('contains "/docs/"'));
  check("robots.txt points at the sitemap", read("robots.txt").includes("Sitemap: https://defiscoring.com/sitemap.xml"));
  check("canonical/titles render (home page has a <title>)", /<title>[^<]+<\/title>/.test(read("index.html")));
  check("release.json carries the commit", JSON.parse(read("release.json")).sha === process.env.GITHUB_SHA);

  // ---- every built page (#79): title, canonical, structured data, navigation
  const PAGES = fs.readdirSync(DIST, { recursive: true }).map((f) => f.split(path.sep).join("/"))
    .filter((f) => /(^|\/)index\.html$/.test(f) || f === "404.html").sort();
  const urlOf = (f) => "/" + f.replace(/index\.html$/, "");
  const html = Object.fromEntries(PAGES.map((f) => [f, read(f)]));
  check("every route in the route manifest is a built page, plus 404.html",
    PAGES.length === DASHBOARD.length + PUBLIC.length + AUDITS.length + 1, PAGES.length);
  const noTitle = PAGES.filter((f) => { const m = html[f].match(/<title>([^<]*)<\/title>/g); return !m || m.length !== 1 || !/<title>\s*\S/.test(m[0]); });
  check("every built page has exactly one non-empty <title>", noTitle.length === 0, noTitle);
  const indexable = PAGES.filter((f) => !/<meta name="robots" content="noindex/.test(html[f]));
  const canonical = (f) => html[f].match(/<link rel="canonical" href="([^"]*)">/)?.[1];
  const badCanonical = indexable.filter((f) => canonical(f) !== `https://defiscoring.com${urlOf(f)}`);
  check("every indexable page has a canonical link to its own URL on the apex", badCanonical.length === 0,
    badCanonical.map((f) => [f, canonical(f)]));
  // The audit pages use the dashboard layout, not _includes/head.html.
  const AUDIT_PAGES = ["audits/index.html", ...AUDITS.map((a) => `audits/${a}/index.html`)];
  const meta = (f, k) => html[f].match(new RegExp(`<meta (?:property|name)="${k}" content="([^"]+)">`))?.[1];
  const generic = "On-chain credit scoring and portfolio risk for DeFi.";
  const badAudit = AUDIT_PAGES.filter((f) => !indexable.includes(f) || meta(f, "description") === generic || meta(f, "og:url") !== canonical(f) ||
    ["og:title", "og:description", "og:image", "twitter:card", "twitter:title"].some((k) => !meta(f, k)));
  check("the audit pages have sharing tags and a description of their own", badAudit.length === 0, badAudit);
  check("…and no two of them share a description", new Set(AUDIT_PAGES.map((f) => meta(f, "description"))).size === AUDIT_PAGES.length);
  const taggedPrivate = PAGES.filter((f) => f.startsWith("dashboard/") && (canonical(f) || meta(f, "og:url")));
  check("noindex dashboard pages get no canonical link or sharing tags", taggedPrivate.length === 0, taggedPrivate);
  const wrongCanonical = PAGES.filter((f) => canonical(f) && canonical(f) !== `https://defiscoring.com${urlOf(f)}`);
  check("no page (noindex included) names another page as its canonical", wrongCanonical.length === 0, wrongCanonical.map((f) => [f, canonical(f)]));
  check("indexable pages include the home, pricing, methodology and API pages",
    ["index.html", "pricing/index.html", "methodology/index.html", "api/index.html"].every((f) => indexable.includes(f)));
  const ldBad = [];
  let ldCount = 0;
  for (const f of PAGES) for (const m of html[f].matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    ldCount++;
    try { const j = JSON.parse(m[1]); if (!j || typeof j !== "object" || !j["@context"] && !j["@graph"]) ldBad.push([f, "no @context"]); }
    catch (e) { ldBad.push([f, e.message]); }
  }
  check("every JSON-LD block on every page parses and has an @context", ldBad.length === 0 && ldCount > 0, { ldCount, ldBad: ldBad.slice(0, 5) });
  check("every indexable page with a canonical carries JSON-LD",
    indexable.filter((f) => canonical(f) && !/application\/ld\+json/.test(html[f])).length === 0,
    indexable.filter((f) => canonical(f) && !/application\/ld\+json/.test(html[f])));
  // Navigation: every link in a <nav> or the dashboard sidebar, on every page.
  const navLinks = new Map();
  for (const f of PAGES) {
    const blocks = [...html[f].matchAll(/<nav\b[\s\S]*?<\/nav>/g)].map((m) => m[0]);
    const side = html[f].match(/<aside[^>]*id="defi-sidebar"[\s\S]*?<\/aside>/);
    if (side) blocks.push(side[0]);
    for (const b of blocks) for (const m of b.matchAll(/href="([^"]*)"/g)) if (!navLinks.has(m[1])) navLinks.set(m[1], f);
  }
  const resolves = (href, from) => {
    if (/^(https?:|mailto:)/.test(href)) return true;   // off-site: not the build's to resolve
    const [p, frag] = href.split("#");
    const target = p === "" ? from : (p.startsWith("/") ? p.slice(1) : path.posix.join(path.posix.dirname(from), p));
    const file = target === "" || target.endsWith("/") ? target + "index.html" : target;
    if (!exists(file)) return false;
    return !frag || read(file).includes(`id="${frag}"`);
  };
  const deadNav = [...navLinks].filter(([h, f]) => !resolves(h, f));
  check("every navigation link on every page resolves to a built page (and its #anchor)", deadNav.length === 0 && navLinks.size >= 20,
    { links: navLinks.size, dead: deadNav });
  check("the dashboard sidebar links every dashboard section that is in the nav",
    ["/dashboard/", "/dashboard/score/", "/dashboard/portfolio/", "/account/"].every((h) => navLinks.has(h)), [...navLinks.keys()]);
  // Every internal href and src on every built page (#555), not only the
  // navigation: a page that links a path the build no longer publishes
  // (/docs/..., excluded on purpose) would otherwise 404 in production.
  // Paths the Worker answers itself are not files of the build.
  const WORKER_ROUTE = /^\/(api|badge|card|share|auth|webhooks|health|onchain|release\.json$)(\/|$)/;
  const pathResolves = (href, from) => {
    const p = href.split("#")[0].split("?")[0];
    if (p === "") return true;
    const target = p.startsWith("/") ? p.slice(1) : path.posix.join(path.posix.dirname(from), p);
    if (exists(target) && fs.statSync(path.join(DIST, target)).isFile()) return true;
    return exists(path.posix.join(target, "index.html"));
  };
  const internal = (h) => !/^([a-z][a-z0-9+.-]*:|\/\/|#|\{\{|\$\{)/i.test(h) && !h.includes("{{");
  // Inline-script string fragments ("' + badgeUrl + '") are not links.
  const notLink = (h) => /['+\s]/.test(h);
  const deadAll = new Map();
  let linkCount = 0;
  for (const f of PAGES) for (const m of html[f].matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    const h = m[1];
    if (notLink(h) || !internal(h) || (h.startsWith("/") && WORKER_ROUTE.test(h.split("?")[0]))) continue;
    linkCount++;
    if (!pathResolves(h, f) && !deadAll.has(h)) deadAll.set(h, f);
  }
  // Empty since /research/watchlists/ links /dashboard/watchlist/ (was the
  // unbuilt /dashboard/watchlist.html). A new dead link fails this check.
  const KNOWN_DEAD = [];
  check("every internal href/src on every page resolves to a built file, apart from the recorded dead links",
    JSON.stringify([...deadAll.keys()].sort()) === JSON.stringify([...KNOWN_DEAD].sort()) && linkCount > 100,
    { linkCount, dead: [...deadAll] });
  check("the API page links the published migration notes, not the unpublished /docs copy",
    /href="\/api\/migration\/"/.test(html["api/index.html"]) && !/href="\/docs\//.test(html["api/index.html"]));
  check("a link to an unpublished /docs path would be caught", !pathResolves("/docs/api-migration.md", "api/index.html"));
  {
    // Exact layout: front matter and a comment, the wrapper's opening line,
    // the source byte for byte, then the closing wrapper. Sliced at the
    // wrapper rather than parsed, so nothing in the body is rewritten.
    const OPEN = '<div class="legal-page" markdown="1">\n\n', CLOSE = "\n\n</div>\n";
    const pub = fs.readFileSync("api/migration.md", "utf8"), src = fs.readFileSync("docs/api-migration.md", "utf8");
    const at = pub.indexOf(OPEN), body = at < 0 ? null : pub.slice(at + OPEN.length);
    check("api/migration.md is the published copy of docs/api-migration.md, word for word",
      pub.startsWith("---\n") && at > 0 && body === src.replace(/\n+$/, "") + CLOSE, { at, body: body?.length, src: src.length });
  }
  // ---- third-party scripts (#1731): served from here, byte for byte as published
  {
    check("vendored scripts: every file matches its size, checksum and licence in assets/vendor/manifest.json", checkVendor().length === 0, checkVendor());
    const s = checkSite(DIST);
    check("no page or script loads a script from another site, no page has code inside it, and each vendored file is named with its integrity value", s.problems.length === 0, s.problems);
    check("…and the five libraries are all in use", s.used.join() === "chart.js,ethers,jspdf,jspdf-autotable,lucide", s.used);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vendor-"));
    const V = path.join(tmp, "assets/vendor"), fresh = () => { fs.rmSync(V, { recursive: true, force: true }); fs.cpSync("assets/vendor", V, { recursive: true }); };
    const files = JSON.parse(fs.readFileSync("assets/vendor/manifest.json", "utf8")).files;
    const caught = (code, f) => checkVendor(tmp).some((p) => p.code === code && p.file === f);
    const missed = [];
    for (const v of files) {
      fresh();
      const at = path.join(tmp, v.file), b = fs.readFileSync(at);
      b[b.length >> 1] ^= 1; fs.writeFileSync(at, b);
      if (!caught("checksum", v.file) || !caught("integrity", v.file)) missed.push(v.file);
    }
    check("one changed bit in any vendored file is caught", files.length === 5 && missed.length === 0, missed);
    fresh(); fs.writeFileSync(path.join(V, "extra.js"), "1"); check("a vendored file nobody listed is caught", caught("not_listed", "assets/vendor/extra.js"));
    fresh(); fs.rmSync(path.join(tmp, files[0].licence_file)); check("a missing licence is caught", caught("licence_missing", files[0].licence_file));
    fresh(); fs.rmSync(path.join(tmp, files[1].file)); check("a missing library is caught", caught("file_missing", files[1].file));
    fs.rmSync(tmp, { recursive: true, force: true });

    const el = 'var s = document.createElement("script");';
    const refused = {
      "a tag": '<script src="https://cdn.example/x.js"></script>', "a tag without a scheme": "<script defer src='//cdn.example/x.js'></script>",
      "a tag without quotes": "<script src=https://cdn.example/x.js></script>", "a data address": '<script src="data:text/javascript,1"></script>',
      "a run-time element": `${el} s.src = "https://cdn.example/x.js";`, "a constant": `const U = "https://cdn.example/x.js"; ${el} s.src = U;`,
      "setAttribute": `${el} s.setAttribute("src", "https://cdn.example/x.js");`, "an element of another document": 'el = doc.createElement(\'script\'); el.src = "//cdn.example/x.js";',
      "a computed address": `${el} s.src = base + "/x.js";`, "a template": `${el} s.src = \`https://\${h}/x.js\`;`,
      "a constant set twice": `let u = "/a.js"; u = pick(); ${el} s.src = u;`, "a second address": `${el} s.src = "/a.js"; s.src = "https://cdn.example/x.js";`,
      "a second element with the same name": `${el} s.src = "/a.js"; ${el} s.src = "https://cdn.example/x.js";`,
      "an element with no name": 'document.body.appendChild(document.createElement("script"));',
      "import()": 'import("https://cdn.example/x.js")', "a static import": 'import x from "https://cdn.example/x.js";', "importScripts": 'importScripts("https://cdn.example/x.js")',
    };
    const through = Object.entries(refused).filter(([, t]) => outsideScripts("a.js", t).length === 0).map(([k]) => k);
    check("a script from another site is refused however it is loaded", through.length === 0, through);
    const allowed = { "a tag": '<script src="/assets/js/a.js"></script>', "an element": `${el} s.src = "/assets/js/a.js";`, "a constant": `const U = "/a.js"; ${el} s.src = U;`,
      "an import": 'import("./a.js")', "a Node sample on a page": 'import { createHmac } from "node:crypto";', "an outside link": '<a href="https://example.org/x.js">x</a>' };
    const blocked = Object.entries(allowed).filter(([, t]) => outsideScripts("a.js", t).length).map(([k]) => k);
    check("…and one from this site is not", blocked.length === 0, blocked);
    const code = { "a script": "<script>go()</script>", "a module": '<script type="module">go()</script>', "a typed script": "<script type=text/javascript>go()</script>",
      "a handler": '<a href="/x" onclick="go()">x</a>', "a handler after a long style": `<a style="a:b;c:d" class='x' onmouseover="go()">x</a>`, "a handler without quotes": "<img src=x onerror=go()>", "an address that is code": '<a href="javascript:go()">x</a>' };
    const unseen = Object.entries(code).filter(([, t]) => inlineCode("a/index.html", t).length === 0).map(([k]) => k);
    check("code inside a page is caught however it is written", unseen.length === 0, unseen);
    check("…also when a script writes the handler", inlineCode("assets/js/a.js", 'el.innerHTML = `<button type="button" onclick="go()">x</button>`;').length === 1);
    const data = { "a file": '<script src="/a.js" defer></script>', "structured data": '<script type="application/ld+json">{"a":"<b onclick=1>"}</script>', "a data block": '<script type="application/json" id="x">{}</script>', "a word": "<p>one = two, on = off</p>", "a data attribute": '<a data-onclick="x">x</a>' };
    const wrong = Object.entries(data).filter(([, t]) => inlineCode("a/index.html", t).length).map(([k]) => k);
    check("…and data, files and words are not code", wrong.length === 0, wrong);
  }
  check("a dead navigation link would be caught", !resolves("/dashboard/no-such-section/", "index.html") && !resolves("/#no-such-anchor", "index.html"));

  // ---- release identity: one revision, the exact checkout (pull_request runs
  // build GitHub's merge commit, whose SHA differs from the PR head)
  const MERGE = "abd0927" + "0".repeat(33), HEAD = "b6a874a" + "f".repeat(33);
  const pr = releaseIdentity({ GITHUB_SHA: MERGE, RELEASE_SHA: MERGE, RELEASE_HEAD_SHA: HEAD });
  check("head ≠ merge: release sha is the built merge commit, the PR head is recorded separately",
    pr.sha === MERGE && pr.head_sha === HEAD, pr);
  const stale = releaseIdentity({ GITHUB_SHA: HEAD, RELEASE_SHA: MERGE });
  check("RELEASE_SHA (the verified checkout) wins over GITHUB_SHA", stale.sha === MERGE && !("head_sha" in stale), stale);
  check("on main (head = merge) no separate head_sha is written",
    !("head_sha" in releaseIdentity({ RELEASE_SHA: MERGE, RELEASE_HEAD_SHA: MERGE })));
  check("no revision at all is recorded as null (local builds)", releaseIdentity({}).sha === null);
  let threw = null;
  try { releaseIdentity({ RELEASE_SHA: "abd0927" }); } catch (e) { threw = e.message; }
  check("an abbreviated revision is refused", /full 40-hex/.test(threw || ""), threw);
  process.env.RELEASE_SHA = MERGE; process.env.RELEASE_HEAD_SHA = HEAD; process.env.GITHUB_SHA = HEAD;
  const r2 = await build({ out: OUT + "-pr", time: "2026-12-08T00:00:00Z" });
  const rel2 = JSON.parse(fs.readFileSync(path.join(path.resolve(OUT + "-pr"), "release.json"), "utf8"));
  check("a PR build stamps the merge commit it built, not GITHUB_SHA or the head", rel2.sha === MERGE && rel2.head_sha === HEAD, rel2);
  fs.rmSync(path.resolve(OUT + "-pr"), { recursive: true, force: true });
  delete process.env.RELEASE_SHA; delete process.env.RELEASE_HEAD_SHA;

  // ---- publish manifest: the allowlist behind the denylist
  const published = fs.readdirSync(DIST, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.relative(DIST, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"));
  check("every published file is inside the publish manifest", checkPublishManifest(published).length === 0,
    checkPublishManifest(published).slice(0, 5));
  check("the build reports the file count it checked", r2.files > 1000, r2.files);
  const additions = ["NOTES.md", "ops-runbook/index.html", "internal/plan.txt", "assets/js/build.mjs", "assets/dump.sql",
    "assets/.env", "dashboard/.git/config", "wrangler.jsonc", "assets/app.js.map", "migrations/0001_init.sql"];
  const caught = checkPublishManifest([...published, ...additions]);
  check("representative internal additions are refused by the manifest", additions.every((a) => caught.includes(a)),
    additions.filter((a) => !caught.includes(a)));

  // ---- Worker target (#79): the same build serves the Worker's assets. The
  // Pages router bundle must not be in them: `release-assets.mjs
  // check-publish` refuses it (only_pages) and workerd's dry-run bundle fails
  // on a second worker script in the assets directory.
  const WOUT = path.resolve(OUT + "-worker");
  const rw = await build({ out: OUT + "-worker", time: "2026-12-08T00:00:00Z", target: "worker" });
  check("worker target: no _worker.js, and the build says which target it built",
    !fs.existsSync(path.join(WOUT, "_worker.js")) && rw.target === "worker", rw.target);
  const cp = spawnSync(process.execPath, ["scripts/release-assets.mjs", "check-publish", "--site", WOUT], { encoding: "utf8" });
  check("worker target: release-assets check-publish (target worker) accepts the output", cp.status === 0, cp.stderr || cp.stdout);
  const cpPages = spawnSync(process.execPath, ["scripts/release-assets.mjs", "check-publish", "--site", DIST], { encoding: "utf8" });
  check("pages target: check-publish (target worker) refuses it, naming _worker.js",
    cpPages.status !== 0 && /_worker\.js/.test(cpPages.stderr + cpPages.stdout), cpPages.status);
  const wFiles = fs.readdirSync(WOUT, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.relative(WOUT, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/")).sort();
  const pFiles = published.slice().sort();
  const sameBytes = wFiles.filter((f) => f !== "release.json")
    .filter((f) => !fs.readFileSync(path.join(WOUT, f)).equals(fs.readFileSync(path.join(DIST, f))));
  check("worker target = pages target minus _worker.js, byte for byte (same build time)",
    JSON.stringify(wFiles) === JSON.stringify(pFiles.filter((f) => f !== "_worker.js")) && sameBytes.length === 0,
    { onlyPages: pFiles.filter((f) => !wFiles.includes(f)), onlyWorker: wFiles.filter((f) => !pFiles.includes(f)), differ: sameBytes.slice(0, 5) });
  check("worker target writes release.json (the canary stamp deploy.yml used to printf)",
    typeof JSON.parse(fs.readFileSync(path.join(WOUT, "release.json"), "utf8")).built_at === "string");
  fs.rmSync(WOUT, { recursive: true, force: true });
  let tErr = null;
  try { await build({ out: OUT + "-bad", target: "wroker" }); } catch (e) { tErr = e.message; }
  check("an unknown target is refused before anything is written", /unknown build target "wroker"/.test(tErr || "") && !fs.existsSync(path.resolve(OUT + "-bad")), tErr);
  const cliOpts = cliOptions(["--target", "worker", "--out=_site", "--config", "_config.yml,x.yml", "--force-out"]);
  check("CLI flags map onto build() options", cliOpts.target === "worker" && cliOpts.out === "_site" && cliOpts.config === "_config.yml,x.yml" && cliOpts.force === true, cliOpts);
  let cErr = null; try { cliOptions(["--targt", "worker"]); } catch (e) { cErr = e.message; }
  check("an unknown CLI flag is refused", /unknown option --targt/.test(cErr || ""), cErr);

  // ---- config overlay (#597 rehearsal without Jekyll): `--config a,b` semantics
  const merged = mergeConfig({ a: 1, n: { x: 1, y: 2 }, l: [1, 2] }, { a: 2, n: { y: 3 }, l: [9] });
  check("overlay: later files win, mappings merge key by key, lists are replaced (Jekyll deep_merge_hashes)",
    merged.a === 2 && merged.n.x === 1 && merged.n.y === 3 && JSON.stringify(merged.l) === "[9]", merged);
  const ovDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-overlay-"));
  const flagOn = path.join(ovDir, "flag-on.yml");
  fs.writeFileSync(flagOn, "research_entry: true\n");
  const base = loadConfig();
  const over = loadConfig(`_config.yml,${flagOn}`);
  check("overlay: research_entry is false in _config.yml and true with the flag-on overlay, nothing else changes",
    base.research_entry === false && over.research_entry === true &&
      JSON.stringify({ ...over, research_entry: false }) === JSON.stringify(base), { base: base.research_entry, over: over.research_entry });
  let oErr = null; try { loadConfig(`_config.yml,${path.join(ovDir, "missing.yml")}`); } catch (e) { oErr = e.message; }
  check("overlay: a missing config file is refused by name", /missing\.yml does not exist/.test(oErr || ""), oErr);
  fs.writeFileSync(path.join(ovDir, "list.yml"), "- a\n- b\n");
  oErr = null; try { loadConfig(`_config.yml,${path.join(ovDir, "list.yml")}`); } catch (e) { oErr = e.message; }
  check("overlay: a config file that is not a mapping is refused", /not a YAML mapping/.test(oErr || ""), oErr);
  const ON = path.resolve(OUT + "-research-on");
  await build({ out: OUT + "-research-on", time: "2026-12-08T00:00:00Z", config: `_config.yml,${flagOn}` });
  const researchLinks = (f) => (fs.readFileSync(f, "utf8").match(/href="\/research\/"/g) || []).length;
  check("overlay build: the flag-on copy links /research/ from the home page; the default build does not",
    researchLinks(path.join(ON, "index.html")) > 0 && researchLinks(path.join(DIST, "index.html")) === 0,
    { on: researchLinks(path.join(ON, "index.html")), off: researchLinks(path.join(DIST, "index.html")) });
  // The default build must not inherit the overlay from the previous call.
  const OFF2 = path.resolve(OUT + "-research-off");
  await build({ out: OUT + "-research-off", time: "2026-12-08T00:00:00Z" });
  check("overlay does not leak: the next default build is flag-off again", researchLinks(path.join(OFF2, "index.html")) === 0);
  // The two footer links that wait for the owner: an address to write to, and public status.
  const waiting = path.join(ovDir, "footer.yml");
  fs.writeFileSync(waiting, 'support_email: "help@example.test"\npublic_status: true\n');
  const FOOT = path.resolve(OUT + "-footer-on");
  await build({ out: OUT + "-footer-on", time: "2026-12-08T00:00:00Z", config: `_config.yml,${waiting}` });
  const footLinks = (dir) => ["index.html", "pricing/index.html", "dashboard/index.html", "audits/aave-v3-openzeppelin/index.html"].map((f) => {
    const h = fs.readFileSync(path.join(dir, f), "utf8"), foot = h.slice(h.indexOf('<footer class="df-footer">'));
    return [(foot.match(/<a href="mailto:help@example\.test">Contact support<\/a>/g) || []).length, (foot.match(/<a href="\/trust\/">Trust center<\/a>/g) || []).length, (foot.match(/mailto:|Contact support|\/trust\//g) || []).length].join();
  });
  check("the footer shows Contact support and the Trust center only once _config.yml has an address and public_status",
    footLinks(FOOT).every((x) => x === "1,1,3") && (base.support_email || base.public_status || footLinks(DIST).every((x) => x === "0,0,0")), { on: footLinks(FOOT), off: footLinks(DIST) });
  for (const d of [ON, OFF2, FOOT, ovDir]) fs.rmSync(d, { recursive: true, force: true });

  // ---- output guard: build() empties its output first, so the output path
  // must never be the checkout, a parent of it, / or $HOME, and must be a
  // known output name or a temp directory unless forced.
  const R = path.resolve(".");
  const ENV = { RUNNER_TEMP: path.join(os.tmpdir(), "runner-temp") };
  const og = (o, opts = {}) => outputProblem(o, { root: R, env: ENV, ...opts });
  const refusedOut = [["..", /contains the repository/], [".", /repository root/], ["/", /filesystem root/],
    [os.homedir(), /home directory/], ["assets", /not a build output/], ["_layouts/x", /not a build output/],
    ["/srv/site-out", /outside the repository and outside the temp/], [os.tmpdir(), /contains the repository|outside/]];
  const wrong = refusedOut.filter(([o, re]) => !re.test(og(o) || "")).map(([o]) => [o, og(o)]);
  check("output guard: repo root, its parents, /, $HOME, a source directory and an unlisted outside path are refused", wrong.length === 0, wrong);
  const allowed = ["dist", "_site", "test-dist-x", "dist/sub", path.join(os.tmpdir(), "site-out"), path.join(ENV.RUNNER_TEMP, "site-research-on")];
  check("output guard: dist, _site, test-dist-*, and a directory inside the temp dir or $RUNNER_TEMP are allowed",
    allowed.every((o) => og(o) === null), allowed.map((o) => [o, og(o)]).filter(([, v]) => v));
  check("output guard: force allows an outside path or a non-output name, never the checkout, a parent, / or $HOME",
    og("/srv/site-out", { force: true }) === null && og("build", { force: true }) === null &&
      ["..", ".", "/", os.homedir()].every((o) => og(o, { force: true })), null);
  // The CLI, end to end, in a throwaway checkout: SITE_OUT=.. must not delete
  // the parent (it holds a canary), even with SITE_OUT_FORCE=1.
  const sbx = fs.mkdtempSync(path.join(os.tmpdir(), "site-guard-"));
  const repo = path.join(sbx, "repo");
  for (const f of ["scripts/build-site.mjs", "scripts/publish-manifest.mjs", "scripts/publish-manifest.json", "_config.yml"]) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.copyFileSync(f, path.join(repo, f));
  }
  fs.mkdirSync(path.join(repo, "_layouts")); fs.mkdirSync(path.join(repo, "assets"));
  fs.symlinkSync(path.resolve("node_modules"), path.join(repo, "node_modules"), "dir");
  fs.writeFileSync(path.join(sbx, "canary.txt"), "parent");
  fs.writeFileSync(path.join(repo, "assets", "keep.txt"), "source");
  const runOut = (out, extra = {}) => spawnSync(process.execPath, [path.join(repo, "scripts/build-site.mjs")],
    { cwd: repo, encoding: "utf8", env: { ...process.env, SITE_OUT: out, ...extra } });
  const cases = [["..", {}], ["..", { SITE_OUT_FORCE: "1" }], [".", {}], ["assets", {}]];
  const outcomes = cases.map(([o, e]) => { const x = runOut(o, e); return { o, e, status: x.status, err: String(x.stderr || x.error || "").trim().split("\n")[0] }; });
  check("CLI: SITE_OUT=.., SITE_OUT=.. forced, SITE_OUT=. and SITE_OUT=assets each exit 1 with a refusal",
    outcomes.every((x) => x.status === 1 && /refusing to build into/.test(x.err)), outcomes);
  check("CLI: the parent's canary, the checkout and the source directory all survive",
    fs.existsSync(path.join(sbx, "canary.txt")) && fs.existsSync(path.join(repo, "_config.yml")) && fs.existsSync(path.join(repo, "assets", "keep.txt")));
  fs.rmSync(sbx, { recursive: true, force: true });

  // ---- which build the browser and workerd suites serve (test/lib/site-dir.cjs)
  {
    const { siteDir } = createRequire(import.meta.url)("./lib/site-dir.cjs");
    const r = fs.mkdtempSync(path.join(os.tmpdir(), "site-dir-"));
    const mk = (d) => { fs.mkdirSync(path.join(r, d), { recursive: true }); fs.writeFileSync(path.join(r, d, "index.html"), "x"); };
    const at = (env = {}, explicit) => siteDir({ env, explicit, root: r });
    const none = at();
    mk("_site");
    const onlySite = at();
    mk("dist");
    const both = at();
    check("site dir: neither built names dist/; only _site/ built serves _site/; dist/ (the Node build) wins when built",
      none === path.join(r, "dist") && onlySite === path.join(r, "_site") && both === path.join(r, "dist"), { none, onlySite, both });
    check("site dir: SITE_DIR and an explicit --site override the default",
      at({ SITE_DIR: "/x/on" }) === "/x/on" && at({ SITE_DIR: "/x/on" }, "/y") === "/y", null);
    const harnessSrc = fs.readFileSync("test/browser-harness.cjs", "utf8") + fs.readFileSync("test/onboarding-a11y.cjs", "utf8") +
      fs.readFileSync("test/workerd-flow.cjs", "utf8") + fs.readFileSync("test/google-signin-e2e.cjs", "utf8");
    check("site dir: no browser or workerd suite hard-codes _site/ as its default",
      !/path\.join\([^)]*"_site"\)/.test(harnessSrc) && (harnessSrc.match(/lib\/site-dir\.cjs/g) || []).length >= 4, null);
    fs.rmSync(r, { recursive: true, force: true });
  }

  // ---- markdown: a fence's language cannot break out of its class attribute
  const fenced = renderMarkdown('```x" onmouseover="alert(1)\ncode\n```\n');
  check("a quote in a code fence's language stays inside the class attribute",
    /^<div class="language-x highlighter-rouge">/.test(fenced) && !fenced.includes("onmouseover"), fenced.slice(0, 80));
  check("an ordinary fence keeps its Rouge language class",
    renderMarkdown("```js\nx\n```\n").startsWith('<div class="language-js highlighter-rouge">'), null);
  check("kramdown {#id} becomes the heading id and is not visible text",
    renderMarkdown("## 7. Asset risk ratings (demo model) {#asset-risk}\n").includes('<h2 id="asset-risk">7. Asset risk ratings (demo model)</h2>'));

  // ---- markdown: a wide table or code block scrolls in a named box
  const boxed = renderMarkdown('## 2. "Limits" & `GET /a`\n\n| Plan | Requests |  |\n|---|---|---|\n| Free | `real: true` | 1 |\n\n```json\n{}\n```\n\n### Next\n\n```\nx\n```\n\n```\ny\n```\n');
  check("a table sits in a focusable box named after its heading and columns, with quotes and markup escaped",
    boxed.includes('<div class="mh-scroll" role="region" tabindex="0" aria-label="2. “Limits” &amp; GET /a table: Plan, Requests">\n<table>') && boxed.includes("</table>\n</div>\n"), boxed.slice(0, 400));
  check("a code block is focusable, named after its heading and numbered under it",
    ["2. “Limits” &amp; GET /a, code example 1", "Next, code example 1", "Next, code example 2"].every((n) => boxed.includes(`<pre class="highlight" role="group" tabindex="0" aria-label="${n}">`)), boxed);
  check("without a heading the names still say what the box is",
    /aria-label="Table: A, B"/.test(renderMarkdown("| A | B |\n|---|---|\n| 1 | 2 |\n")) && /aria-label="Code example 1"/.test(renderMarkdown("```\nx\n```\n")));
  const label = (src) => { const h = renderMarkdown(src); return [/<p class="doc-code">([^<]*)<\/p>/.exec(h)?.[1], /<code>([\s\S]*?)<\/code>/.exec(h)?.[1]]; };
  const labels = [["```http\nGET /a\n```\n", "Request", "GET /a\n"], ["```json\n// 200\n{}\n```\n", "Response 200", "{}\n"], ["```json\n// 503 — storage <b> unavailable\n{}\n```\n", "Response 503, storage &lt;b&gt; unavailable", "{}\n"],
    ["```json\n// alert.fired\n{}\n```\n", "alert.fired", "{}\n"], ["```json\n{}\n```\n", "JSON", "{}\n"], ["```text Formula\na\n```\n", "Formula", "a\n"], ["```bash\n// a\n```\n", "Shell", "// a\n"], ["```\na\n```\n", "Example", "a\n"]];
  check("a code block says what it is: a request, a response with its status, or its caption; the status line is no part of the sample",
    labels.every(([src, name, code]) => { const [n, c] = label(src); return n === name && c === code; }), labels.map(([src]) => label(src)));
  const table = (...cells) => renderMarkdown(`| A | B | C | D |\n|---|---|---|---|\n| ${cells.join(" | ")} |\n`);
  check("a table with sentences in several of its columns is marked to scroll rather than be squeezed",
    table("a", "word ".repeat(9), "word ".repeat(9), "b").includes("mh-prose") && !table("a", "word ".repeat(9), "b", "c").includes("mh-prose"));
  const rows = (...codes) => renderMarkdown(`| Code | Meaning |\n|---|---|\n${codes.map((c) => `| ${c} | text |\n`).join("")}`);
  check("codes too long to stand beside their meaning are marked, two in a cell included; short codes and words are not",
    / mh-codes"/.test(rows("`GET /a`, `GET /api/v1/assets/{id}`")) && ![rows("`needs-evidence`"), rows("`GET /api/v1/assets/{id}`", "Free"), rows("the asset risk methodology")].some((h) => h.includes("mh-codes")));
  check("a short code in a table is marked to stay on one line; a long one and one outside a table are not",
    boxed.includes('highlighter-rouge mh-short">real: true</code>') && !rows("`GET /api/v1/assets/{id}`").includes("mh-short") && !renderMarkdown("`real: true`\n").includes("mh-short"));
  for (const f of ["api/index.html", "api/migration/index.html", "methodology/index.html", "methodology/capitalization/index.html", "methodology/corrections/index.html", "methodology/inclusion-policy/index.html"]) {
    const html = read(f), names = [...html.matchAll(/<div class="mh-scroll[^"]*" role="region" tabindex="0" aria-label="([^"]+)">\n<table>/g)].map((m) => m[1]);
    check(`${f}: every table is in a box, and no two boxes share a name`, names.length > 0 && names.length === (html.match(/<table/g) || []).length && new Set(names).size === names.length, names);
  }

  // ---- the contents list of a long document
  for (const [f, crumbs, current] of [["methodology/index.html", ["/"], "page"], ["api/index.html", ["/"], null], ["api/migration/index.html", ["/", "/api/"], null],
    ["methodology/capitalization/index.html", ["/", "/methodology/"], "true"], ["methodology/corrections/index.html", ["/", "/methodology/"], "true"], ["methodology/inclusion-policy/index.html", ["/", "/methodology/"], "true"]]) {
    const html = read(f), part = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
    const ids = (s, re) => [...s.matchAll(re)].map((m) => m[1]);
    const body = html.slice(html.indexOf("</nav>", html.indexOf('class="doc-toc"')));
    const wanted = ids(body, /<h[23] id="([^"]+)"/g), fold = ids(part('<details class="doc-toc__fold">', "</details>"), /href="#([^"]+)"/g), rail = ids(part('<div class="doc-toc__rail">', "</nav>"), /href="#([^"]+)"/g);
    check(`${f}: the contents list names every section and sub-section in order, in the fold and in the rail`,
      wanted.length > 2 && fold.join() === wanted.join() && rail.join() === wanted.join() && (html.match(/id="contents"/g) || []).length === 1 && html.indexOf("</h1>") < html.indexOf('id="contents"'), { wanted, fold, rail });
    check(`${f}: the fold is closed without a script, and the lists are balanced`, html.includes('<details class="doc-toc__fold"><summary id="contents">') &&
      ["ul", "li"].every((t) => { const s = part('<nav class="doc-toc"', "</nav>"); return (s.match(new RegExp(`<${t}>`, "g")) || []).length === (s.match(new RegExp(`</${t}>`, "g")) || []).length; }));
    const trail = part('<nav class="rs-crumbs"', "</nav>");
    check(`${f}: the breadcrumb leads back up and ends on this page`, ids(trail, /<a href="([^"]+)"/g).join() === crumbs.join() && /<span aria-current="page">[^<]+<\/span>$/.test(trail.trim()), trail);
    const mark = /<a href="\/methodology\/"(?: aria-current="(\w+)")?>Methodology<\/a>/.exec(html);
    check(`${f}: the header marks Methodology only inside that section`, !!mark && (mark[1] || null) === current, mark && mark[0]);
  }
  // What an integrator reads names nothing that only a maintainer can open.
  for (const f of ["api/index.html", "api/migration/index.html"]) {
    const html = read(f), main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    const inner = main.replace(/<pre[\s\S]*?<\/pre>/g, "").replace(/<[^>]+>|&#\d+;/g, " ").match(/#\d{2,}|\b(?:docs|test|worker|assets|scripts|migrations)\/[\w./-]+|[\w-]+\.(?:mjs|cjs|js|sql|md)\b/g);
    check(`${f}: no repository path, issue number or test name`, inner === null && !main.includes("<!--"), inner);
  }
  check("a page that does not ask for a contents list has none", !read("privacy/index.html").includes("doc-toc") && !read("privacy/index.html").includes("doc-back"));

  // ---- what a page loads only when it has a use for it
  // Every dashboard page used to load the score pill and the AI review of a
  // contract, and the home page the styles of the legal and account pages.
  const everyPage = fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith(".html") && !f.startsWith("prototype")).map((f) => [f, read(f)]);
  for (const [what, uses, file] of [
    ["the protocol score pill", /\sdata-protocol="/, "js/risk-badge.js"],
    ["the AI review of a contract", /\sdata-(audit="|auto-audit)/, "js/ai-auditor.js"],
    ["the reading pages' styles", /class="legal-page"/, "css/reading.css"],
    ["the account pages' styles", /class="(account|privacy)-page"/, "css/account.css"],
  ]) {
    const wrong = everyPage.filter(([, html]) => uses.test(html) !== html.includes(`/assets/${file}`)).map(([f]) => f);
    check(`${file}: loaded by exactly the pages that use ${what}`, wrong.length === 0, wrong);
  }
  const dashLayout = new Liquid();
  dashLayout.registerFilter("relative_url", (x) => x);
  const optional = fs.readFileSync(new URL("../_layouts/dashboard.html", import.meta.url), "utf8").split("\n").filter((l) => /risk-badge\.js|ai-auditor\.js/.test(l)).join("\n");
  const loads = (content) => (dashLayout.parseAndRenderSync(optional, { content }).match(/[\w-]+\.js/g) || []).join();
  check("the dashboard layout loads each script as soon as a page has an element for it, and not for a look-alike",
    loads('<i data-protocol="aave-v3"></i>') === "risk-badge.js" && loads('<div data-audit="0x1"></div>') === "ai-auditor.js" &&
    loads("<div data-auto-audit></div>") === "ai-auditor.js" && loads('<p data-audit-count></p><p data-protocols="2"></p>') === "",
    optional);
  const accountCss = read("assets/css/account.css");
  check("reduced motion still stops the privacy switch: its rule follows the one it overrides",
    accountCss.lastIndexOf(".switch-slider::before { transition: none; }") > accountCss.lastIndexOf("transition: transform .2s") && !read("assets/css/landing.css").includes("switch-slider"));

  // ---- markdown: kramdown-compatible anchors that in-page links rely on
  const apiPage = read("api/index.html");
  for (const id of ["api-documentation", "general-information", "authentication", "a-protocol-safety-score", "b-wallet-credit-score", "webhooks-plus-and-enterprise"])
    check(`api page has heading id #${id} (as kramdown produced it)`, apiPage.includes(`id="${id}"`));
  check("the markdown=\"1\" attribute is consumed, as kramdown did", !/markdown="1"/.test(apiPage));
  const meth = read("methodology/index.html");
  check("markdown directly under a markdown=\"1\" div is still rendered",
    /<strong>A wallet we cannot score returns/.test(meth) && !/\*\*A wallet we cannot score/.test(meth));

  // ---- the parity check is not loose enough to hide a real difference
  // Both trees start as the routes the check requires, taken from two real
  // builds made at different times: A is the build above, B a later one. They
  // differ only where a build writes its own time.
  const tmp = fs.mkdtempSync(path.join(TMP, "parity-"));
  const A = path.join(tmp, "a"), B = path.join(tmp, "b");
  const page = read("pricing/index.html");
  const mk = (dir, files) => { for (const [f, c] of Object.entries(files)) { if (c === null) continue; fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); } };
  await build({ out: OUT + "-later", time: "2026-12-13T17:11:14Z" });
  const baseA = Object.fromEntries(REQUIRED_ROUTES.map((f) => [f, read(f)]));
  const baseB = Object.fromEntries(REQUIRED_ROUTES.map((f) => [f, fs.readFileSync(path.join(path.resolve(OUT + "-later"), f), "utf8")]));
  fs.rmSync(path.resolve(OUT + "-later"), { recursive: true, force: true });
  // A value of null leaves that file out of the tree.
  const trees = (a = {}, b = a) => {
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
    mk(A, { ...baseA, ...a }); mk(B, { ...baseB, ...b });
    return compare(A, B);
  };
  const clean = (r) => r.ok && !r.problems.length && !r.differing.length;
  const only = (r, file) => !r.ok && !r.problems.length && r.differing.length === 1 && r.differing[0].file === file;
  const brief = (r) => ({ ok: r.ok, problems: r.problems, differing: r.differing, compared: r.compared });

  // The list itself: every check below iterates it, so a route dropped from
  // it would otherwise go unnoticed.
  const MUST = ["index.html", "dashboard/index.html", "methodology/index.html", "pricing/index.html", "404.html",
    "robots.txt", "sitemap.xml", "feed.xml", "assets/favicon/site.webmanifest", "assets/data/protocols.json"];
  check("parity requires the home, dashboard, methodology, pricing and 404 pages, robots.txt, the sitemap, the feed, the web manifest and protocols.json",
    MUST.every((f) => REQUIRED_ROUTES.includes(f)), MUST.filter((f) => !REQUIRED_ROUTES.includes(f)));

  let r = trees();
  check("parity: two builds made at different times are equal, and the report counts the files compared",
    clean(r) && r.compared === REQUIRED_ROUTES.length && r.identical + r.normalisedIdentical === r.compared && r.normalisedIdentical >= 7, brief(r));

  // -- populated trees and required routes
  fs.rmSync(tmp, { recursive: true, force: true });
  r = compare(A, B);
  check("parity fails when both trees are missing", !r.ok && r.problems.length === 2 && r.problems.every((p) => /does not exist/.test(p)), brief(r));
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  r = compare(A, B);
  check("parity fails when both trees are empty", !r.ok && r.problems.length === 2 && r.problems.every((p) => /is empty/.test(p)), brief(r));
  mk(A, baseA);
  r = compare(A, B);
  check("parity fails when only the new tree is empty", !r.ok && r.problems.some((p) => /the new tree .* is empty/.test(p)), brief(r));
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
  mk(A, { "docs/notes.md": "x" }); mk(B, { "release.json": "{}" });   // no shared file (and docs/ is not an explained drop any more)
  r = compare(A, B);
  check("parity fails when the trees have no file in common", !r.ok && r.compared === 0 && r.problems.includes("the two trees have no file in common"), brief(r));
  const notNamed = [];
  for (const f of REQUIRED_ROUTES) {
    for (const [label, a, b] of [["both", { [f]: null }, { [f]: null }], ["old", { [f]: null }, {}], ["new", {}, { [f]: null }]]) {
      r = trees(a, b);
      const want = (label === "both" ? ["old", "new"] : [label]).map((side) => `required route ${f} is missing from the ${side} tree`);
      if (r.ok || !want.every((w) => r.problems.includes(w)) || r.problems.length !== want.length) notNamed.push({ f, label, problems: r.problems });
    }
  }
  check("parity fails, naming the route, when a required route is missing from either tree or from both", notNamed.length === 0, notNamed.slice(0, 3));
  // #555: the two file lists are equal except the reviewed set (the publish
  // manifest's only_pages / only_worker, release.json, Pages platform files).
  // An internal file reappearing in the Jekyll baseline is a failure.
  for (const f of ["docs/x.md", "SECRETS.md", "threat_model.md", "CHANGELOG.md", "package.json"]) {
    r = trees({ [f]: "internal" }, {});
    check(`parity fails when the old tree holds ${f} that the new one does not (no file is dropped on purpose)`,
      !r.ok && JSON.stringify(r.onlyOld) === JSON.stringify([f]) && !r.droppedOk.length, { ok: r.ok, onlyOld: r.onlyOld, droppedOk: r.droppedOk });
  }
  r = trees({}, { "_worker.js": "export default {}", "release.json": "{}" });
  check("parity accepts _worker.js (only_pages) and release.json on the new side only", r.ok && r.addedOk.join() === "_worker.js,release.json", brief(r));
  // Both targets of the Node build write a stamp (#79): its own time may
  // differ, the commit it names may not.
  const stamp = (sha, at) => JSON.stringify({ sha, built_at: at }) + "\n";
  const c1 = "a".repeat(40), c2 = "b".repeat(40), t1 = "2026-12-24T10:00:00.000Z", t2 = "2026-12-24T10:00:03.500Z";
  r = trees({ "release.json": stamp(c1, t1) }, { "release.json": stamp(c1, t2) });
  check("parity ignores built_at alone in release.json", r.ok, brief(r));
  r = trees({ "release.json": stamp(c1, t1) }, { "release.json": stamp(c2, t1) });
  check("parity flags two builds stamped with different commits", !r.ok, brief(r));
  r = trees({ "release.json": stamp(c1, t1) }, { "release.json": JSON.stringify({ sha: c1 }) + "\n" });
  check("parity flags a stamp that lost built_at", !r.ok, brief(r));
  r = trees({}, { "docs/x.md": "internal" });
  check("parity fails on an internal file only the new tree holds", !r.ok && r.onlyNew.join() === "docs/x.md", r.onlyNew);
  r = trees({ "index.html": "" });
  check("parity fails when a required route is empty on both sides", !r.ok && r.problems.length === 2 && r.problems.every((p) => /required route index\.html is empty/.test(p)), brief(r));

  // The command the workflow runs, not only the function behind it.
  const cli = (...args) => spawnSync(process.execPath, ["scripts/parity.mjs", ...args], { encoding: "utf8" });
  fs.rmSync(tmp, { recursive: true, force: true });
  let run = cli("--old", A, "--new", B);
  check("the parity command exits non-zero with a message for two missing trees",
    run.status === 1 && /^PROBLEM the old tree .* does not exist$/m.test(run.stdout) && /^PROBLEM the new tree .* does not exist$/m.test(run.stdout),
    { status: run.status, out: run.stdout.slice(0, 300) });
  trees();
  run = cli("--old", A, "--new", B);
  check("the parity command exits 0 on two equal trees and states the count of files compared",
    run.status === 0 && new RegExp(`^files compared: +${REQUIRED_ROUTES.length}$`, "m").test(run.stdout) && !/PROBLEM/.test(run.stdout),
    { status: run.status, out: run.stdout.slice(0, 300) });

  // -- pages
  const mutations = {
    "a changed word": page.replace("Pricing", "Pricxng"),
    "a removed attribute": page.replace(/ rel="noopener"/, ""),
    "a changed script src": page.replace(/src="\/assets\/js\/([a-z-]+)\.js/, 'src="/assets/js/$1-x.js'),
    "a dropped element": page.replace(/<h1[\s\S]*?<\/h1>/, ""),
    "a space removed between inline elements": page.replace(/<\/strong> /, "</strong>"),
  };
  for (const [label, mutated] of Object.entries(mutations)) {
    r = trees({ "p/index.html": page }, { "p/index.html": mutated });
    check(`parity flags ${label}`, mutated !== page && only(r, "p/index.html"), { applied: mutated !== page, r: brief(r) });
  }
  r = trees({ "p/index.html": page, "x.png": "\x89PNG1" }, { "p/index.html": page.replace(/v=\d+/g, "v=9999999999"), "x.png": "\x89PNG2" });
  check("parity ignores a cache-buster change but flags a changed binary", only(r, "x.png"), brief(r));
  check("the normaliser leaves <pre> whitespace alone",
    normalise("<pre>a\n\n  b</pre>") === "<pre>a\n\n  b</pre>" && normalise("<p>a</p>\n\n  <p>b</p>") === "<p>a</p>\n<p>b</p>");

  // A page that states evidence and release times, as a research page does.
  const stamped = (datetime, text, release) => page.replace("</body>",
    `<p>Evidence as of <time datetime="${datetime}">${text}</time>. Release ${release}.</p></body>`);
  const evidence = stamped("2026-12-01T00:00:00Z", "2026-12-01 00:00 UTC", "2026-12-01T09:30:00Z");
  const footer = /Page rendered \d{4}-\d\d-\d\d \d\d:\d\d UTC/;
  const rebuilt = evidence.replace(footer, "Page rendered 2026-12-13 17:11 UTC").replace(/([?&]v=)\d+/g, "$11797181874");
  r = trees({ "p/index.html": evidence }, { "p/index.html": rebuilt });
  check("parity ignores a difference only in the rendered-at footer and the cache-buster",
    footer.test(evidence) && /[?&]v=\d{9,}/.test(evidence) && rebuilt !== evidence && clean(r) && r.normalisedIdentical >= 8, brief(r));
  const pageTimes = {
    "an evidence time in a datetime attribute": stamped("2026-12-08T00:00:00Z", "2026-12-01 00:00 UTC", "2026-12-01T09:30:00Z"),
    "an evidence time in text": stamped("2026-12-01T00:00:00Z", "2026-12-08 00:00 UTC", "2026-12-01T09:30:00Z"),
    "a release time in text": stamped("2026-12-01T00:00:00Z", "2026-12-01 00:00 UTC", "2026-12-08T09:30:00Z"),
  };
  for (const [label, mutated] of Object.entries(pageTimes)) {
    r = trees({ "p/index.html": evidence }, { "p/index.html": mutated.replace(footer, "Page rendered 2026-12-13 17:11 UTC") });
    check(`parity flags a page whose only real difference is ${label}`, only(r, "p/index.html"), brief(r));
  }

  // -- the feed and the sitemap: a build's own time, and nothing else
  const urlset = (built, audit) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
    `<url>\n<loc>https://defiscoring.com/pricing/</loc>\n<lastmod>${built}</lastmod>\n</url>` +
    `<url>\n<loc>https://defiscoring.com/audits/x/</loc>\n<lastmod>${audit}</lastmod>\n</url></urlset>`;
  const T1 = "2026-12-08T00:00:00+00:00", T2 = "2026-12-13T17:11:14+00:00";
  check("the two builds' feeds carry the build times these cases assume",
    baseA["feed.xml"].includes(`<updated>${T1}</updated>`) && baseB["feed.xml"].includes(`<updated>${T2}</updated>`) &&
      baseA["sitemap.xml"].includes(`<lastmod>${T1}</lastmod>`) && baseB["sitemap.xml"].includes(`<lastmod>${T2}</lastmod>`));
  r = trees({ "sitemap.xml": urlset(T1, "2021-03-16T00:00:00+00:00") }, { "sitemap.xml": urlset(T2, "2021-03-16T00:00:00+00:00") });
  check("parity ignores a sitemap <lastmod> that is each tree's own build time", clean(r), brief(r));
  r = trees({ "sitemap.xml": urlset(T1, "2021-03-16T00:00:00+00:00") }, { "sitemap.xml": urlset(T2, "2021-03-23T00:00:00+00:00") });
  check("parity flags a changed audit date in the sitemap", only(r, "sitemap.xml"), brief(r));
  r = trees({ "sitemap.xml": urlset(T1, "2021-03-16T00:00:00+00:00") }, { "sitemap.xml": urlset("2026-12-12T00:00:00+00:00", "2021-03-16T00:00:00+00:00") });
  check("parity flags a sitemap <lastmod> that is not that tree's build time", only(r, "sitemap.xml"), brief(r));
  const entry = (t) => `<entry><title>Note</title><updated>${t}</updated></entry></feed>`;
  r = trees({ "feed.xml": baseA["feed.xml"].replace("</feed>", entry("2026-12-01T00:00:00+00:00")) },
    { "feed.xml": baseB["feed.xml"].replace("</feed>", entry("2026-12-08T00:00:00+00:00")) });
  check("parity flags a changed entry date in the feed, not the feed's own <updated>", only(r, "feed.xml"), brief(r));

  // -- copied JSON is compared byte for byte
  const FX_DIR = "assets/fixtures/research/assets";
  const fxName = fs.readdirSync(path.join(DIST, FX_DIR)).sort().find((f) => /"as_of": "2026-12-01T00:00:00Z"/.test(read(`${FX_DIR}/${f}`)));
  const fx = `${FX_DIR}/${fxName}`, fixture = read(fx);
  const shifted = fixture.replace('"as_of": "2026-12-01T00:00:00Z"', '"as_of": "2026-12-08T00:00:00Z"');
  r = trees({ [fx]: fixture });
  check("parity passes a research fixture copied unchanged", clean(r) && r.compared === REQUIRED_ROUTES.length + 1, brief(r));
  r = trees({ [fx]: fixture }, { [fx]: shifted });
  check("parity flags a one-week shift of one as_of in a research fixture",
    shifted !== fixture && shifted.length === fixture.length && only(r, fx) && /as_of/.test(r.differing[0].old), brief(r));
  const snap = { as_of: "2026-12-01T00:00:00Z", cap_as_of: "2026-12-01T00:00:00Z", observed_at: "2026-12-01T00:00:00Z",
    ingested_at: "2026-12-01T00:00:05Z", recorded_at: "2026-12-01T00:00:06Z", released_at: "2026-12-01T09:30:00Z",
    generated_at: "2026-12-01T09:30:00Z", evidence: [{ retrieved_at: "2026-11-30T23:59:00Z" }] };
  const missed = [];
  for (const k of [...Object.keys(snap).filter((key) => key !== "evidence"), "evidence.retrieved_at"]) {
    const later = JSON.parse(JSON.stringify(snap));
    if (k === "evidence.retrieved_at") later.evidence[0].retrieved_at = "2026-12-07T23:59:00Z";
    else later[k] = snap[k].replace("2026-12-01", "2026-12-08");
    r = trees({ "assets/data/snap.json": JSON.stringify(snap, null, 1) }, { "assets/data/snap.json": JSON.stringify(later, null, 1) });
    if (!only(r, "assets/data/snap.json")) missed.push({ k, r: brief(r) });
  }
  check("parity flags a change to any single timestamp in a copied JSON file (as_of, cap_as_of, observed_at, release, evidence, generated_at)",
    missed.length === 0, missed.slice(0, 3));
  const MF = "assets/favicon/site.webmanifest";
  const dated = (t) => baseA[MF].replace(/\}\s*$/, `,"updated":"${t}"}`);
  r = trees({ [MF]: dated("2026-12-01T00:00:00Z") }, { [MF]: dated("2026-12-08T00:00:00Z") });
  check("parity flags a changed timestamp in the web manifest", dated("x") !== baseA[MF] && only(r, MF), brief(r));

  // -- JSON rendered from a template: one named field, nothing else
  const PJ = "assets/data/protocols.json", protocols = baseA[PJ];
  const genAt = JSON.parse(protocols).generated_at;
  const regen = protocols.replace(`"generated_at": "${genAt}"`, '"generated_at": "2027-01-05T03:04:05+00:00"');
  r = trees({}, { [PJ]: regen });
  check("parity ignores a change to generated_at alone in protocols.json",
    genAt === T1 && regen !== protocols && clean(r) && r.normalisedIdentical >= 1, brief(r));
  const slug = JSON.parse(protocols).protocols[0].slug;
  const protocolChanges = {
    "another field changed as well": regen.replace(`"slug": "${slug}"`, `"slug": "${slug}-x"`),
    "the version changed as well": regen.replace('"version": 1', '"version": 2'),
    "a nested generated_at changed as well": regen.replace('"protocols": [', '"meta": { "generated_at": "2026-12-08T00:00:00+00:00" },\n  "protocols": ['),
    "generated_at is not a timestamp": protocols.replace(`"generated_at": "${genAt}"`, '"generated_at": ""'),
    "the file is no longer JSON": regen.replace(/\}\s*$/, ""),
  };
  const nestedOld = protocols.replace('"protocols": [', '"meta": { "generated_at": "2026-12-01T00:00:00+00:00" },\n  "protocols": [');
  for (const [label, mutated] of Object.entries(protocolChanges)) {
    r = trees(label.startsWith("a nested") ? { [PJ]: nestedOld } : {}, { [PJ]: mutated });
    check(`parity flags protocols.json when ${label}`, mutated !== regen && mutated !== protocols && only(r, PJ), brief(r));
  }

  // -- bytes that are not UTF-8: every one decodes to U+FFFD, so a file and
  // its copy re-encoded through a string (or holding another such byte) read
  // the same once decoded. They are different files.
  const bytes = (...parts) => Buffer.concat(parts.map((p) => (typeof p === "number" ? Buffer.from([p]) : Buffer.from(p))));
  const reencoded = (buf) => Buffer.from(buf.toString("utf8"));
  const [slugHead, slugTail] = protocols.split(`"slug": "${slug}`);
  const slugLine = slugHead.split("\n").length;
  const latin1 = bytes('{\n "issuer": "Soci', 0xe9, 't\u00e9",\n "as_of": "2026-12-01T00:00:00Z"\n}\n');
  const protocolsRaw = bytes(slugHead, `"slug": "${slug}`, 0xe9, slugTail);
  const pageRaw = bytes(page.replace("</body>", "<p>Soci"), 0xe9, "t\u00e9</p></body>");
  const notUtf8 = [
    ["a copied JSON file re-encoded through a string", "assets/data/snap.json", latin1, reencoded(latin1), 2],
    ["a copied JSON file holding another byte that is not UTF-8", "assets/data/snap.json", bytes('{"k":"', 0xff, '"}'), bytes('{"k":"', 0xfe, '"}'), 1],
    ["the web manifest re-encoded through a string", MF, bytes('{"name":"', 0xe9, '"}'), reencoded(bytes('{"name":"', 0xe9, '"}')), 1],
    ["protocols.json re-encoded through a string", PJ, protocolsRaw, reencoded(protocolsRaw), slugLine],
    ["a rendered page re-encoded through a string", "p/index.html", pageRaw, reencoded(pageRaw), pageRaw.toString("latin1").split("</body>")[0].split("\n").length],
  ];
  for (const [label, file, a, b, line] of notUtf8) {
    r = trees({ [file]: a }, { [file]: b });
    const d = r.differing[0] || {};
    check(`parity flags ${label}, naming the line and the byte`,
      !a.equals(b) && a.toString("utf8") === b.toString("utf8") && only(r, file) && d.line === line && d.old !== d.new && /\(byte \d+: 0x[0-9a-f]{2}\)$/.test(d.old),
      brief(r));
  }
  // With generated_at changed as well: the bytes are still not text, so the
  // one field a build may change is not masked either.
  r = trees({ [PJ]: protocolsRaw }, { [PJ]: Buffer.from(reencoded(protocolsRaw).toString("utf8").replace(`"generated_at": "${genAt}"`, '"generated_at": "2027-01-05T03:04:05+00:00"')) });
  check("parity does not normalise protocols.json when it is not valid UTF-8, and says so", only(r, PJ) && /not valid UTF-8/.test(r.differing[0].note), brief(r));
  r = trees({ "assets/data/snap.json": reencoded(latin1) });
  check("parity passes a copied JSON file holding U+FFFD on both sides (valid UTF-8, unchanged)", clean(r) && r.compared === REQUIRED_ROUTES.length + 1, brief(r));
  fs.rmSync(tmp, { recursive: true, force: true });

  fs.rmSync(DIST, { recursive: true, force: true });
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
  } finally { cleanup(); }
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
