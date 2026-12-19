// Every site URL the Worker or a page script hands out resolves to a page the
// build publishes, and its #anchor exists (#151, #153, #158). A link under
// docs/ never resolves: _config.yml excludes docs/ and the publish manifest
// refuses it. KNOWN_DEAD lists links found dead when this check was added;
// it may only shrink.
//
// Not in test/run.mjs SUITES yet (owned by S03; requested on #200).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePublished } from "./lib/published-url.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// Owner of each: S07's directory and ranking lane (publish the contract pages
// or point these at /methodology/ sections), recorded on #200.
const KNOWN_DEAD = new Set([
  "/docs/data-contracts/capitalization/",
  "/docs/data-contracts/capitalization/#coverage",
  "/docs/models/registry/",
  "/docs/methodology/first-cohort-selection/",
]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out); else if (/\.(js|mjs)$/.test(e.name)) out.push(rel);
  }
  return out;
}

// String literals that are site-relative page URLs: '/methodology/…', '/docs/…'.
const URL_RE = /['"`](\/(?:methodology|docs|research|privacy|terms|disclaimer|pricing)\/[A-Za-z0-9/_.-]*(?:#[A-Za-z0-9_-]*)?)['"`]/g;
const found = new Map();
for (const f of [...walk("worker"), ...walk("assets/js")]) {
  const src = fs.readFileSync(path.join(root, f), "utf8").replace(/^\s*\/\/.*$/gm, "");
  for (const m of src.matchAll(URL_RE)) if (!found.has(m[1])) found.set(m[1], f);
}
check(`found site URLs in worker/ and assets/js (${found.size})`, found.size >= 5, [...found.keys()]);

const dead = [];
for (const [url, file] of found) {
  const r = resolvePublished(root, url.replace(/#$/, ""));
  const ok = !!r && r.anchorOk;
  if (KNOWN_DEAD.has(url)) continue;
  check(`${url} (${file}) resolves to a published page${url.includes("#") ? " and anchor" : ""}`, ok, r ? { file: r.file, anchor: r.anchorOk } : "no published page");
  if (!ok) dead.push(url);
}
for (const url of KNOWN_DEAD) {
  const r = resolvePublished(root, url.replace(/#$/, ""));
  check(`known-dead list is current: ${url} is still handed out and still dead (fix it, then delete the entry)`, found.has(url) && !(r && r.anchorOk));
}
for (const [url, want] of [
  ["/methodology/inclusion-policy/", "policies/inclusion.md"],
  ["/methodology/corrections/", "policies/corrections.md"],
  ["/methodology/#classification", "methodology.md"],
]) {
  const r = resolvePublished(root, url);
  check(`${url} is published from ${want}`, r && r.file === want && r.anchorOk, r && r.file);
}
// The mirrored id rule matches the build: every heading id the resolver derives
// for methodology.md is an id in the built page, and vice versa.
{
  const { renderMarkdown } = await import("../scripts/build-site.mjs");
  const { anchorsOf } = await import("./lib/published-url.mjs");
  const src = fs.readFileSync(path.join(root, "methodology.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").replace(/\{%-?\s*comment[\s\S]*?endcomment\s*-?%\}/g, "");
  const html = renderMarkdown(src);
  const built = new Set([...html.matchAll(/<h[1-6][^>]*\bid="([^"]+)"/g)].map((m) => m[1]));
  const mine = anchorsOf(src);
  const missing = [...built].filter((x) => !mine.has(x)), extra = [...mine].filter((x) => !built.has(x));
  check(`resolver heading ids equal the build's for methodology.md (${built.size} ids)`, built.size > 20 && missing.length === 0 && extra.length === 0, { missing, extra });
}
check("fixture: a URL under docs/ does not resolve (excluded from the build)", resolvePublished(root, "/docs/data-contracts/registry/") === null);
check("fixture: a missing anchor on a real page does not resolve", resolvePublished(root, "/methodology/#no-such-anchor").anchorOk === false);

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
