// The Pages build (scripts/build-site.mjs): what it must produce, what it
// must never publish, and proof that the parity check (scripts/parity.mjs)
// is strict enough to notice a real difference.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { build, renderMarkdown, releaseIdentity, checkPublishManifest } from "../scripts/build-site.mjs";
import { compare, normalise } from "../scripts/parity.mjs";

const OUT = "test-dist-build";
const DIST = path.resolve(OUT);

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
  "portfolio-rwa-exposure", "report-issue", "risk-chatbot", "risk-profiler", "rwa-asset-score", "rwa-chatbot",
  "scanner", "score", "settings", "states-gallery", "watchlist", "yield-risk-adjusted"];
const PUBLIC = ["", "account", "account/privacy", "admin", "api", "audits", "badge", "disclaimer",
  "methodology", "pricing", "privacy", "terms",
  "research", "research/alerts/rule", "research/asset", "research/changelog", "research/compare",
  "research/portfolio", "research/portfolio/import", "research/rating", "research/review/incident",
  "research/review/report", "research/review/verify", "research/views", "research/watchlists"];
const AUDITS = ["aave-v3-openzeppelin", "aave-v3-trail-of-bits", "compound-v3-chainsecurity",
  "compound-v3-openzeppelin", "uniswap-v3-abdk", "uniswap-v3-trail-of-bits"];
const FILES = ["404.html", "robots.txt", "sitemap.xml", "feed.xml", "release.json", "_worker.js",
  "assets/favicon/site.webmanifest"];

(async () => {
  delete process.env.RELEASE_SHA; delete process.env.RELEASE_HEAD_SHA;
  process.env.GITHUB_SHA = "0123456789abcdef0123456789abcdef01234567";
  await build({ out: OUT, time: "2026-12-08T00:00:00Z" });

  // ---- route manifest
  check("24 dashboard pages are built", DASHBOARD.length === 24 && DASHBOARD.every((d) => exists(`dashboard/${d ? d + "/" : ""}index.html`)),
    DASHBOARD.filter((d) => !exists(`dashboard/${d ? d + "/" : ""}index.html`)));
  check("every public page is built", PUBLIC.every((p) => exists(`${p ? p + "/" : ""}index.html`)),
    PUBLIC.filter((p) => !exists(`${p ? p + "/" : ""}index.html`)));
  check("every audit report page is built", AUDITS.every((a) => exists(`audits/${a}/index.html`)),
    AUDITS.filter((a) => !exists(`audits/${a}/index.html`)));
  check("feed, sitemap, robots, 404, manifest, release stamp and router are built", FILES.every(exists), FILES.filter((f) => !exists(f)));
  const built = fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith("index.html")).length;
  check("no page exists that the manifest does not list", built === DASHBOARD.length + PUBLIC.length + AUDITS.length,
    { built, listed: DASHBOARD.length + PUBLIC.length + AUDITS.length });

  // ---- never published
  const NEVER = ["SECRETS.md", "threat_model.md", "AUDIT.md", "CHANGELOG.md", "package.json", "package-lock.json",
    "docs", "scripts", "test", "worker", "migrations", "functions-src", "wrangler.jsonc", "_config.yml",
    "Gemfile", "Gemfile.lock", ".github", "node_modules", "_site", "README.md", "replit.md", "_data", "_includes", "_layouts"];
  check("no internal file or directory reaches the output", NEVER.every((p) => !exists(p)), NEVER.filter(exists));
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

  // ---- markdown: a fence's language cannot break out of its class attribute
  const fenced = renderMarkdown('```x" onmouseover="alert(1)\ncode\n```\n');
  check("a quote in a code fence's language stays inside the class attribute",
    /^<div class="language-x highlighter-rouge">/.test(fenced) && !fenced.includes("onmouseover"), fenced.slice(0, 80));
  check("an ordinary fence keeps its Rouge language class",
    renderMarkdown("```js\nx\n```\n").startsWith('<div class="language-js highlighter-rouge">'), null);
  check("kramdown {#id} becomes the heading id and is not visible text",
    renderMarkdown("## 7. Asset risk ratings (demo model) {#asset-risk}\n").includes('<h2 id="asset-risk">7. Asset risk ratings (demo model)</h2>'));

  // ---- markdown: kramdown-compatible anchors that in-page links rely on
  const apiPage = read("api/index.html");
  for (const id of ["api-documentation", "general-information", "authentication", "a-protocol-safety-score", "b-wallet-credit-score", "webhooks-plus-and-enterprise"])
    check(`api page has heading id #${id} (as kramdown produced it)`, apiPage.includes(`id="${id}"`));
  check("the markdown=\"1\" attribute is consumed, as kramdown did", !/markdown="1"/.test(apiPage));
  const meth = read("methodology/index.html");
  check("markdown directly under a markdown=\"1\" div is still rendered",
    /<strong>A wallet we cannot score returns/.test(meth) && !/\*\*A wallet we cannot score/.test(meth));

  // ---- the parity check is not loose enough to hide a real difference
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parity-"));
  const A = path.join(tmp, "a"), B = path.join(tmp, "b");
  const page = read("pricing/index.html");
  const mk = (dir, files) => { for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); } };
  const mutations = {
    "a changed word": page.replace("Pricing", "Pricxng"),
    "a removed attribute": page.replace(/ rel="noopener"/, ""),
    "a changed script src": page.replace(/src="\/assets\/js\/([a-z-]+)\.js/, 'src="/assets/js/$1-x.js'),
    "a dropped element": page.replace(/<h1[\s\S]*?<\/h1>/, ""),
    "a space removed between inline elements": page.replace(/<\/strong> /, "</strong>"),
  };
  for (const [label, mutated] of Object.entries(mutations)) {
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
    mk(A, { "p/index.html": page }); mk(B, { "p/index.html": mutated });
    const r = compare(A, B);
    check(`parity flags ${label}`, mutated !== page && !r.ok && r.differing.length === 1, { applied: mutated !== page, r: r.differing });
  }
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
  mk(A, { "p/index.html": page, "x.png": "\x89PNG1" }); mk(B, { "p/index.html": page.replace(/v=\d+/g, "v=9999999999"), "x.png": "\x89PNG2" });
  let r = compare(A, B);
  check("parity ignores a cache-buster change but flags a changed binary",
    r.differing.length === 1 && r.differing[0].file === "x.png", r.differing);
  check("the normaliser leaves <pre> whitespace alone",
    normalise("<pre>a\n\n  b</pre>") === "<pre>a\n\n  b</pre>" && normalise("<p>a</p>\n\n  <p>b</p>") === "<p>a</p>\n<p>b</p>");
  fs.rmSync(tmp, { recursive: true, force: true });

  fs.rmSync(DIST, { recursive: true, force: true });
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
