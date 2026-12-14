// worker/lib/internal-paths.js (#555): which request paths the Worker answers
// with a real 404 instead of handing them to the assets binding, whose
// single-page-application fallback would answer with the home page and 200.
// Pure: no Worker, no build.
import { isInternalPath, FORBIDDEN_EXTENSIONS, INTERNAL_TOP, INTERNAL_ROOT_FILES } from "../worker/lib/internal-paths.js";
import { MANIFEST } from "../scripts/publish-manifest.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const path = (p) => new URL(p, "https://defiscoring.com").pathname;   // as the Worker sees it

// ---- kept in step with the publish manifest
check("FORBIDDEN_EXTENSIONS equals scripts/publish-manifest.json forbidden_extensions",
  JSON.stringify(FORBIDDEN_EXTENSIONS) === JSON.stringify(MANIFEST.forbidden_extensions),
  { worker: FORBIDDEN_EXTENSIONS, manifest: MANIFEST.forbidden_extensions });
const overlap = [...INTERNAL_TOP, ...INTERNAL_ROOT_FILES].filter((t) => MANIFEST.top_level.includes(t));
check("no internal entry is something the manifest publishes", overlap.length === 0, overlap);
const blocked = MANIFEST.top_level.filter((t) => isInternalPath("/" + t) || isInternalPath("/" + t + "/"));
check("no top-level entry of the publish manifest is treated as internal", blocked.length === 0, blocked);

// ---- the paths #555 names, and what scripts/verify-pages.mjs asserts
const ISSUE = ["/SECRETS.md", "/threat_model.md", "/AUDIT.md", "/CHANGELOG.md", "/package.json", "/package-lock.json",
  "/docs/DEPLOYMENT.md", "/docs/", "/docs"];
const VERIFY_PAGES = ["/README.md", "/wrangler.jsonc", "/_config.yml", "/scripts/build-site.mjs",
  "/functions-src/pages-router.js", "/worker/index.js", "/migrations/", "/test/run.mjs", "/.github/workflows/pages.yml"];
for (const p of [...ISSUE, ...VERIFY_PAGES]) check(`internal: ${p}`, isInternalPath(path(p)));

// ---- encodings and other spellings of the same files
const SPELLED = ["/%64ocs/x.md", "/docs%2FDEPLOYMENT.md", "/assets/../SECRETS.md", "/assets/%2e%2e/SECRETS.md",
  "/SECRETS.MD", "/assets/app.js.map", "/assets/dump.sql", "/assets/.env", "/.well-known/security.txt",
  "/.git/config", "/dashboard/.git/HEAD", "/Gemfile", "/Gemfile.lock", "/_data/chains.yml", "/_layouts/default.html",
  "/assets/js/x.mjs", "/x.md/", "/%E0%A4%A"];
for (const p of SPELLED) check(`internal: ${p} (as the Worker receives ${path(p)})`, isInternalPath(path(p)));

// ---- published routes and ordinary unknown pages keep the assets path
const PUBLIC = ["/", "/index.html", "/pricing/", "/pricing", "/methodology/", "/api/", "/badge/", "/dashboard/",
  "/dashboard/score/", "/audits/aave-v3-openzeppelin/", "/research/rating/", "/404.html", "/robots.txt", "/sitemap.xml",
  "/feed.xml", "/release.json", "/assets/data/protocols.json", "/assets/favicon/site.webmanifest", "/assets/js/app.js",
  "/assets/css/site.css", "/no-such-page/", "/no-such-page", "/profile", "/docsx/", "/my-docs/", "/research/docs/",
  "/assets/docs.png", "/package.json.html"];
for (const p of PUBLIC) check(`not internal: ${p}`, !isInternalPath(path(p)));
check("not internal: the empty path", !isInternalPath(""));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
