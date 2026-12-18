// #713 prototype pages: prototype/713/ is generated from the design boards in
// docs/design/issue-713/ by scripts/build-prototype-713.mjs. These checks keep
// the pages in step with the boards and keep them out of search and the nav:
// every page is noindex and carries the research-prototype banner, robots.txt
// disallows /prototype/, no page fetches anything, and no site page links in.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll } from "../scripts/build-prototype-713.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "prototype/713");

let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (cond) console.log(`PASS  ${name}`);
  else { failed++; console.log(`FAIL  ${name}${detail === undefined ? "" : `  →  ${JSON.stringify(detail).slice(0, 400)}`}`); }
}

const built = buildAll();
const stale = [...built].filter(([rel, c]) => c !== null && (!fs.existsSync(path.join(OUT, rel)) || fs.readFileSync(path.join(OUT, rel), "utf8") !== c)).map(([rel]) => rel);
check("prototype/713 matches the boards (run node scripts/build-prototype-713.mjs)", stale.length === 0, stale.slice(0, 10));

const onDisk = [];
for (const d of fs.readdirSync(OUT, { withFileTypes: true })) {
  if (d.isDirectory()) for (const f of fs.readdirSync(path.join(OUT, d.name))) onDisk.push(`${d.name}/${f}`);
  else onDisk.push(d.name);
}
const orphans = onDisk.filter((f) => !built.has(f));
check("no page without a board", orphans.length === 0, orphans);

const pages = onDisk.filter((f) => f.endsWith(".html"));
check("pages were generated for all three passes", ["pass1", "pass2", "pass3"].every((p) => pages.some((f) => f.startsWith(p + "/"))) && pages.length > 60, pages.length);
const read = (f) => fs.readFileSync(path.join(OUT, f), "utf8");
check("every page is noindex", pages.every((f) => /<meta name="robots" content="noindex, nofollow">/.test(read(f))), pages.filter((f) => !/noindex/.test(read(f))));
check("every board page carries the research-prototype banner", pages.filter((f) => f !== "screens.html").every((f) => /class="p713-bar" role="note"><strong>Research prototype<\/strong><span>Simulated data · not the DeFi Scoring product/.test(read(f))));
check("no page or the runtime fetches anything", ![...pages, "dc-lite.js"].some((f) => /\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource\(/.test(read(f))),
  [...pages, "dc-lite.js"].filter((f) => /\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource\(/.test(read(f))));
check("no page uses eval or new Function (the CSP has no unsafe-eval)", ![...pages, "dc-lite.js"].some((f) => /\beval\(|new Function\(/.test(read(f))));

const links = [];
for (const f of pages) for (const m of read(f).matchAll(/"href":"([^"]+)"|href="([^"]+)"/g)) {
  const h = m[1] || m[2];
  if (/^(https?:|mailto:|data:|blob:|#)/.test(h) || h.includes("{{")) continue; // holes are resolved by dc-lite.js at run time
  const target = path.normalize(path.join(path.dirname(f), h.split("#")[0]));
  if (h.split("#")[0] && !onDisk.includes(target.split(path.sep).join("/")) && target !== "dc-lite.js") links.push(`${f} → ${h}`);
}
check("every link between prototype pages resolves", links.length === 0, links.slice(0, 10));

const robots = fs.readFileSync(path.join(root, "robots.txt"), "utf8");
check("robots.txt disallows /prototype/", /^Disallow: \/prototype\/$/m.test(robots));

const inbound = [];
const skip = new Set(["prototype", "docs", "node_modules", "dist", "_site", "test", "scripts", ".git"]);
(function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && skip.has(e.name)) continue;
    if (e.isDirectory()) { if (!e.name.startsWith(".")) walk(path.join(dir, e.name), r); }
    else if (/\.(html|md|js|liquid)$/.test(e.name) && /\/prototype\/713|href="\/prototype/.test(fs.readFileSync(path.join(dir, e.name), "utf8"))) inbound.push(r);
  }
})(root, "");
check("no site page links to the prototype (it stays out of the nav)", inbound.length === 0, inbound);

console.log(failed ? `\n${failed} check(s) failed` : "\nall prototype checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
