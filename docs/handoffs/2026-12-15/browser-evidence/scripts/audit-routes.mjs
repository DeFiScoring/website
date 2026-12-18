// Route inventory, internal links, canonical metadata and publish allowlist over a built dist/.
// usage: node audit-routes.mjs <distDir> <outJson>
import fs from "node:fs";
import path from "node:path";
import { listFiles, checkPublishManifest } from "/home/user/website/scripts/publish-manifest.mjs";

const dist = path.resolve(process.argv[2]);
const out = process.argv[3];
const ORIGIN = "https://defiscoring.com";
const files = listFiles(dist);
const html = files.filter((f) => f.endsWith(".html"));
const refused = checkPublishManifest(files, undefined, "pages");

// Compare parsed origins: a prefix test would accept https://defiscoring.com.example.
const sameOrigin = (u) => { try { return new URL(u).origin === new URL(ORIGIN).origin; } catch { return false; } };
const routeOf = (f) => "/" + f.replace(/index\.html$/, "");
const exists = (p) => {
  const clean = decodeURIComponent(p.split("#")[0].split("?")[0]);
  const rel = clean.replace(/^\//, "");
  return [rel, rel + "index.html", rel + "/index.html", rel + ".html"].some((c) => c === "" ? true : files.includes(c));
};

const sitemap = fs.readFileSync(path.join(dist, "sitemap.xml"), "utf8");
const sitemapLocs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

const routes = [];
const broken = [];
const canonProblems = [];
for (const f of html) {
  const s = fs.readFileSync(path.join(dist, f), "utf8");
  const route = routeOf(f);
  const canon = (s.match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) || s.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i) || [])[1] || null;
  const robots = (s.match(/<meta[^>]+name=["']robots["'][^>]*content=["']([^"']+)["']/i) || [])[1] || null;
  const noindex = /noindex/i.test(robots || "");
  const title = (s.match(/<title>([^<]*)<\/title>/i) || [])[1] || null;
  const redirect = /http-equiv=["']refresh["']/i.test(s);
  const inSitemap = sitemapLocs.includes(ORIGIN + route);
  routes.push({ file: f, route, title, canonical: canon, robots, inSitemap, redirect });
  if (!redirect && !f.startsWith("prototype/")) {
    if (!canon) canonProblems.push({ route, problem: "no canonical" });
    else if (!sameOrigin(canon)) canonProblems.push({ route, problem: "canonical not absolute on site origin", canon });
    else if (new URL(canon).pathname !== route && !noindex) canonProblems.push({ route, problem: "indexable page canonical points elsewhere", canon });
  }
  if (noindex && inSitemap) canonProblems.push({ route, problem: "noindex page listed in sitemap" });
  for (const m of s.matchAll(/\s(?:href|src)=["']([^"']+)["']/g)) {
    const u = m[1];
    if (/^(https?:|mailto:|tel:|data:|javascript:|#|\{\{)/.test(u) || u.startsWith("//")) continue;
    const abs = u.startsWith("/") ? u : path.posix.join(path.posix.dirname("/" + f), u);
    if (!exists(abs)) broken.push({ from: route, link: u });
  }
}
for (const loc of sitemapLocs) {
  const r = loc.replace(ORIGIN, "");
  if (!exists(r)) canonProblems.push({ route: r, problem: "sitemap entry has no built page" });
  const rr = routes.find((x) => x.route === r);
  if (rr && /noindex/i.test(rr.robots || "")) {} // covered above
}
const res = { dist, totals: { files: files.length, html: html.length, sitemap: sitemapLocs.length }, publishRefused: refused, brokenInternal: broken, canonicalProblems: canonProblems, routes };
fs.writeFileSync(out, JSON.stringify(res, null, 2));
console.log(JSON.stringify({ totals: res.totals, refused: refused.length, broken: broken.length, canonicalProblems: canonProblems.length }, null, 0));
for (const b of broken.slice(0, 40)) console.log("BROKEN", b.from, "->", b.link);
for (const c of canonProblems) console.log("CANON", JSON.stringify(c));
for (const r of refused.slice(0, 20)) console.log("REFUSED", JSON.stringify(r));
