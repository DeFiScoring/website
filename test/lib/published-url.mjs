// Resolve a site-relative URL (with an optional #anchor) to the source page
// that publishes it, without building the site. Used to check that links the
// API hands out (policy and methodology URLs) point at a published page and an
// existing heading (#151, #153, #158).
//
// A page publishes `permalink:` from its front matter; an index file without
// one publishes its own directory. Directories excluded
// from the build (`exclude:` in _config.yml, plus `_`-prefixed ones) publish
// nothing, so a file under docs/ never satisfies a URL.
import fs from "node:fs";
import path from "node:path";

function excluded(root) {
  const cfg = fs.readFileSync(path.join(root, "_config.yml"), "utf8");
  const m = /^exclude:\s*\n((?:\s+-\s.*\n)+)/m.exec(cfg);
  return new Set(m ? m[1].split("\n").map((l) => l.replace(/^\s+-\s+/, "").trim().replace(/\/$/, "")).filter(Boolean) : []);
}

function sources(root, ex, dir = "", out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.name.startsWith(".") || e.name.startsWith("_") || e.name === "node_modules" || ex.has(rel) || ex.has(e.name)) continue;
    if (e.isDirectory()) { if (!/^(dist|_site|assets|worker|test|scripts|migrations|validation|prototype)$/.test(rel)) sources(root, ex, rel, out); }
    else if (/\.(md|html)$/.test(e.name)) out.push(rel);
  }
  return out;
}

// The heading ids the build gives a page: an explicit trailing {#id}, else
// kramdown's rule as scripts/build-site.mjs applies it (kramdownId, mirrored
// here because it is not exported; test/published-links.mjs compares the two
// against a built page). Plus any explicit id="..." attribute.
function kramdownId(text, used) {
  let id = text.replace(/^[^a-zA-Z]+/, "").replace(/[^a-zA-Z0-9 -]/g, "").replace(/ /g, "-").toLowerCase();
  if (!id) id = "section";
  if (used.has(id)) { const n = used.get(id) + 1; used.set(id, n); return `${id}-${n}`; }
  used.set(id, 0);
  return id;
}
export function anchorsOf(text) {
  const ids = new Set();
  const used = new Map();
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    const h = !fence && /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!h) continue;
    const explicit = /^(.*?)[ \t]*\{#([A-Za-z][\w:-]*)\}[ \t]*$/.exec(h[1]);
    if (explicit) { ids.add(explicit[2]); used.set(explicit[2], 0); continue; }
    // Inline markup is not text: drop emphasis and link syntax, keep code text.
    const plain = h[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, "");
    ids.add(kramdownId(plain, used));
  }
  for (const m of text.matchAll(/\bid="([\w-]+)"/g)) ids.add(m[1]);
  return ids;
}

export function resolvePublished(root, url) {
  const [p, anchor] = url.split("#");
  const want = p.endsWith("/") ? p : p + "/";
  for (const rel of sources(root, excluded(root))) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const fm = /^---\n([\s\S]*?)\n---/.exec(text);
    const permalink = (fm && (/^permalink:\s*(\S+)/m.exec(fm[1]) || [])[1])
      || (/(^|\/)index\.(md|html)$/.test(rel) ? `/${rel.replace(/index\.(md|html)$/, "")}` : null);
    if (permalink === want) return { file: rel, text, anchorOk: !anchor || anchorsOf(text).has(anchor) };
  }
  return null;
}
