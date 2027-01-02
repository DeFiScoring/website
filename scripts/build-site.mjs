#!/usr/bin/env node
// Static site build for Cloudflare Pages: `npm run build` → dist/
//
// Replaces `bundle exec jekyll build`. No Ruby, no Bundler, no _site.
//
// Why not Eleventy: Eleventy reserves `page` for its own object, and these
// templates read `page.title`, `page.dashboard_section`, `page.canonical`
// and friends in about fifty places. Porting would mean rewriting every one
// of them or preprocessing them away, and every rewrite is a place the output
// can drift from what Jekyll produced. This is a thin build on liquidjs —
// the Liquid engine Eleventy itself uses — that reproduces the Jekyll
// semantics these templates depend on, so the templates do not change at
// all and parity can be measured file by file (scripts/parity.mjs).
//
// Reproduced Jekyll behaviour, and nothing else:
//   - front matter → page; no front matter → copied as-is
//   - `defaults` scoped by path and by collection type
//   - permalinks, and the `/path/file.html` default
//   - Liquid first, then Markdown (kramdown-compatible heading ids)
//   - layout chaining through `layout:` front matter
//   - `{% include x.html key=val %}` with `include.key`
//   - site.{config keys, data, pages, time} and the `audits` collection
//   - jekyll-feed's /feed.xml (there are no posts, so it carries no entries)
//
// Deliberately NOT reproduced: publishing every file that lacks front
// matter. Jekyll did that, and so the live site served SECRETS.md,
// threat_model.md, the internal runbooks under docs/ and package.json. The
// output here is allowlisted by PUBLIC_EXCLUDE below, and test/site-build.mjs
// asserts none of those reach dist/.
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import os from "node:os";
import { Liquid } from "liquidjs";
import MarkdownIt from "markdown-it";
import * as yaml from "js-yaml";
import { listFiles, checkPublishManifest } from "./publish-manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Never published, whatever _config.yml says. Each was being served by the
// Jekyll build.
const PUBLIC_EXCLUDE = [
  "docs",              // internal runbooks
  "SECRETS.md",        // secret-name registry and handling policy
  "threat_model.md",
  "AUDIT.md",
  "CHANGELOG.md",
  "package.json",
  "package-lock.json",
  "scripts",
  "functions",
  "functions-src",     // the Pages router source; dist/_worker.js is its bundle
  "dist",
  "_site",
  "release.json",      // written into dist explicitly, never copied
  "eleventy.config.js",
];

// ------------------------------------------------------------------ config
//
// Jekyll's `--config a.yml,b.yml`: the files are read in order and each is
// deep-merged over the ones before it (mappings merge key by key; any other
// value, lists included, replaces). SITE_CONFIG / --config take the same
// comma-separated list, resolved against the repository root, so the #597
// research_entry rehearsal copy is
//   SITE_CONFIG=_config.yml,"$RUNNER_TEMP/flag-on.yml" node scripts/build-site.mjs
// with no Jekyll. The default is _config.yml alone.
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
export function mergeConfig(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) out[k] = isMap(v) && isMap(out[k]) ? mergeConfig(out[k], v) : v;
  return out;
}
export function loadConfig(files = ["_config.yml"]) {
  const list = (Array.isArray(files) ? files : String(files).split(",")).map((f) => f.trim()).filter(Boolean);
  if (!list.length) throw new Error("no site config given (SITE_CONFIG / --config is empty)");
  let merged = {};
  for (const f of list) {
    const abs = path.resolve(ROOT, f);
    if (!fs.existsSync(abs)) throw new Error(`site config ${f} does not exist (${abs})`);
    const doc = yaml.load(fs.readFileSync(abs, "utf8"));
    if (doc != null && !isMap(doc)) throw new Error(`site config ${f} is not a YAML mapping`);
    merged = mergeConfig(merged, doc || {});
  }
  return merged;
}

// Set by build(); the filters and defaultsFor() read these when they run.
let config = loadConfig();
let EXCLUDE = new Set([...(config.exclude || []), ...PUBLIC_EXCLUDE]);

// ---------------------------------------------------------------- discovery

function ignored(rel) {
  const parts = rel.split("/");
  if (/^test-dist-/.test(parts[0]) || EXCLUDE.has(parts[0]) || EXCLUDE.has(rel)) return true;
  // Jekyll skips anything starting with _ . # or ending in ~ (collections and
  // layouts are read explicitly below).
  return parts.some((p) => /^[_.#]/.test(p) || p.endsWith("~"));
}

function walk(dir, rel = "") {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ignored(r)) continue;
    if (ent.isDirectory()) out.push(...walk(path.join(dir, ent.name), r));
    else out.push(r);
  }
  return out;
}

// Jekyll's own YAML_FRONT_MATTER_REGEXP. The closing `---\s*$\n?` matters:
// `\s*` crosses newlines, so blank lines after the closing fence are eaten
// too. A simpler regex leaves them in the body and shifts every page by a line.
const FM = /^(---\s*\n[\s\S]*?\n?)^((---|\.\.\.)\s*$\n?)/m;
function readDoc(abs) {
  const raw = fs.readFileSync(abs, "utf8");
  const m = raw.match(FM);
  if (!m || m.index !== 0) return null;
  return { fm: yaml.load(m[1].replace(/^---\s*\n/, "")) || {}, body: raw.slice(m[0].length) };
}
function hasFrontMatter(abs) {
  const fd = fs.openSync(abs, "r");
  const buf = Buffer.alloc(4);
  fs.readSync(fd, buf, 0, 4, 0);
  fs.closeSync(fd);
  return buf.toString("utf8").startsWith("---") ;
}

function defaultsFor(rel, type) {
  const out = {};
  for (const d of config.defaults || []) {
    const s = d.scope || {};
    if (s.type && s.type !== type) continue;
    if (s.path && !(rel === s.path || rel.startsWith(s.path + "/"))) continue;
    Object.assign(out, d.values || {});
  }
  return out;
}

// Jekyll's page URL: the permalink if given, else /dir/name.html (or /dir/
// for an index file). Output path mirrors it, with index.html for a slash.
function urlFor(rel, fm) {
  if (fm.permalink) return fm.permalink;
  const ext = path.extname(rel);
  const outExt = ext === ".md" ? ".html" : ext;
  const noExt = rel.slice(0, -ext.length);
  if (path.basename(noExt) === "index" && outExt === ".html") {
    const d = path.dirname(noExt);
    return d === "." ? "/" : `/${d}/`;
  }
  return `/${noExt}${outExt}`;
}
const outPathFor = (url) => (url.endsWith("/") ? url + "index.html" : url);

// ------------------------------------------------------------------ markdown

// kramdown's auto_ids, which links into api/methodology/legal pages rely on:
// drop leading non-letters, keep [a-zA-Z0-9 -], spaces to dashes, lowercase;
// empty → "section"; repeats get -1, -2.
function kramdownId(text, used) {
  let id = text.replace(/^[^a-zA-Z]+/, "").replace(/[^a-zA-Z0-9 -]/g, "").replace(/ /g, "-").toLowerCase();
  if (!id) id = "section";
  if (used.has(id)) { const n = used.get(id) + 1; used.set(id, n); return `${id}-${n}`; }
  used.set(id, 0);
  return id;
}
// xhtmlOut: kramdown writes void elements as <hr />, <br />, <img … />.
const md = new MarkdownIt({ html: true, typographer: true, xhtmlOut: true });
// Rouge escapes only & < > in code; quotes stay literal.
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// For attribute values: quotes too.
const escAttr = (s) => esc(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
// Rouge's markup, minus its token <span>s. Nothing in assets/css targets a
// Rouge class, so the spans rendered as plain text; the wrappers are kept so
// any future stylesheet or script hook still finds them.
/** Render markdown exactly as page bodies are rendered (exported for tests). */
export const renderMarkdown = (src) => md.render(src);
md.renderer.rules.code_inline = (tokens, i) =>
  `<code class="language-plaintext highlighter-rouge${tokens[i].meta?.short ? " mh-short" : ""}">${esc(tokens[i].content)}</code>`;
// A table or code block wider than the screen scrolls in a box of its own, which
// needs a name and a place in the tab order: .mh-scroll, as on the model pages.
// A table is a region there and here. The API page has over a hundred code
// blocks, too many to list as landmarks, so those are groups. reading.css draws
// the box, and reading.js takes one with nothing to scroll out of the tab order.
const scrollBox = (role, token) => ` role="${role}" tabindex="0" aria-label="${escAttr(token.meta.name)}"`;
md.renderer.rules.table_open = (tokens, i, options, env, self) =>
  `<div class="mh-scroll${tokens[i].meta.codes ? " mh-codes" : ""}${tokens[i].meta.prose ? " mh-prose" : ""}"${scrollBox("region", tokens[i])}>\n${self.renderToken(tokens, i, options)}`;
md.renderer.rules.table_close = (tokens, i, options, env, self) => `${self.renderToken(tokens, i, options)}</div>\n`;
md.renderer.rules.fence = (tokens, i) => {
  // The fence's info string lands in a class attribute. Keep only the
  // characters a Rouge lexer name can have, so a quote in a fence cannot
  // close the attribute.
  const lang = ((tokens[i].info || "").trim().split(/\s+/)[0] || "").replace(/[^\w+#.-]/g, "") || "plaintext";
  const { label, code } = sample(tokens[i], lang);
  return `<div class="language-${escAttr(lang)} highlighter-rouge"><p class="doc-code">${esc(label)}</p><div class="highlight">` +
    `<pre class="highlight"${scrollBox("group", tokens[i])}><code>${esc(code)}</code></pre></div></div>\n`;
};
// What stands above a code block: a caption written after the language
// ("```text Formula"), or Request and Response for the pairs of the API page.
// A // line that opens a JSON sample is its caption and not part of the sample,
// which is then JSON that can be used as it is.
const LANGUAGES = { json: "JSON", javascript: "JavaScript", js: "JavaScript", bash: "Shell" };
function sample({ info, content }, lang) {
  const [first, ...words] = (info || "").trim().split(/\s+/);
  const caption = first === lang ? words.join(" ") : "";
  const note = lang === "json" && content.match(/^\/\/ *(.+)\n/);
  const status = note && note[1].match(/^(\d{3})\b(?:\s*—\s*)?(.*)$/);
  return {
    label: caption || (status ? `Response ${status[1]}${status[2] ? `, ${status[2]}` : ""}` : note ? note[1] : lang === "http" ? "Request" : LANGUAGES[lang] || "Example"),
    code: note ? content.slice(note[0].length) : content,
  };
}
md.core.ruler.push("kramdown_ids", (state) => {
  const used = new Map();
  for (let i = 0; i < state.tokens.length; i++) {
    const t = state.tokens[i];
    if (t.type !== "heading_open" || t.attrGet("id")) continue;
    const inline = state.tokens[i + 1];
    const children = inline.children || [];
    const raw = children.length
      ? children.filter((c) => c.type === "text" || c.type === "code_inline").map((c) => c.content).join("")
      : inline.content;
    // kramdown: a trailing {#id} is the heading's id and is not visible text.
    const explicit = raw.match(/^(.*?)[ \t]*\{#([A-Za-z][\w:-]*)\}[ \t]*$/);
    let id;
    if (explicit) {
      id = explicit[2];
      const visible = explicit[1];
      if (children.length) {
        const text = [...children].reverse().find((c) => c.type === "text");
        if (text) text.content = text.content.replace(/[ \t]*\{#[A-Za-z][\w:-]*\}[ \t]*$/, "");
        inline.content = visible;
      } else inline.content = visible;
      if (used.has(id)) { const n = used.get(id) + 1; used.set(id, n); id = `${id}-${n}`; }
      else used.set(id, 0);
    } else {
      id = kramdownId(raw, used);
    }
    t.attrSet("id", id);
  }
});
// What a scroll box is called: the heading above it, then the columns of a
// table, because some may be out of view, or the number of a code block.
// .mh-codes marks a list of codes with their meaning in which one code is too
// long to stand beside its meaning on a phone, such as the /api/v1 routes.
// .mh-prose marks a table of four or more columns with sentences in two of them:
// squeezed into a phone, each would be a column of single words.
// .mh-short marks a code in a table that is short enough to stay on one line.
md.core.ruler.push("scroll_box_names", (state) => {
  const T = state.tokens;
  const text = (i) => T[i].children.filter((c) => c.type === "text" || c.type === "code_inline").map((c) => c.content).join("").trim();
  let heading = "", blocks = 0;
  for (let i = 0; i < T.length; i++) {
    if (T[i].type === "heading_open") { heading = text(i + 1); blocks = 0; }
    if (T[i].type === "fence") T[i].meta = { name: `${heading ? `${heading}, code` : "Code"} example ${++blocks}` };
    if (T[i].type !== "table_open") continue;
    const columns = [], first = [], longest = [];
    for (let j = i; T[j].type !== "table_close"; j++) {
      if (T[j].type === "th_open") columns.push(text(j + 1));
      if (T[j].type === "tr_open") longest.at = 0;
      if (T[j].type === "td_open") { const c = longest.at++; longest[c] = Math.max(longest[c] || 0, text(j + 1).length); }
      if (T[j].type === "td_open" && T[j - 1].type === "tr_open") first.push(...T[j + 1].children);
      for (const c of T[j].children || []) if (c.type === "code_inline" && c.content.length <= 16) c.meta = { short: true };
    }
    T[i].meta = {
      name: `${heading ? `${heading} table` : "Table"}: ${columns.filter(Boolean).join(", ")}`,
      codes: columns.length === 2 && first.some((c) => c.type === "code_inline" && c.content.length > 20) &&
        first.every((c) => c.type === "code_inline" || !/\w/.test(c.content)),
      prose: columns.length >= 4 && longest.filter((n) => n > 30).length >= 2,
    };
  }
});
// The headings of a page, in order, for its contents list.
md.core.ruler.push("doc_headings", (state) => {
  const T = state.tokens;
  state.env.headings = T.flatMap((t, i) => t.type !== "heading_open" ? [] : [{
    level: Number(t.tag.slice(1)), id: t.attrGet("id"),
    text: T[i + 1].children.filter((c) => c.type === "text" || c.type === "code_inline").map((c) => c.content).join("").trim(),
  }]);
});

// `toc: true` in the front matter gives a page a list of its sections under the
// title. The list is in the page twice and reading.css shows one of the two: a
// rail beside the text on a wide screen, a closed fold below that. A single
// <details> cannot be open on one and closed on the other without a script.
function withContents(html, headings, rel) {
  const link = (h) => `<a href="#${escAttr(h.id)}">${esc(h.text)}</a>`;
  let items = "", sections = 0, sub = false;
  for (const h of headings) {
    if (h.level === 2) { items += `${sub ? "</ul>" : ""}${sections++ ? "</li>" : ""}\n<li>${link(h)}`; sub = false; }
    if (h.level === 3 && sections) { items += `${sub ? "" : "\n<ul>"}\n<li>${link(h)}</li>`; sub = true; }
  }
  const title = html.match(/<h1[ >][\s\S]*?<\/h1>\n(?:<div class="legal-meta">.*<\/div>\n)?/);
  if (!title || !sections) throw new Error(`${rel} asks for a contents list but has no ${title ? "section" : "title"}`);
  const list = `<ul>${items}${sub ? "</ul>" : ""}</li>\n</ul>`;
  const at = title.index + title[0].length;
  return `${html.slice(0, at)}<nav class="doc-toc" aria-label="On this page">\n` +
    `<details class="doc-toc__fold"><summary id="contents">On this page</summary>\n${list}\n</details>\n` +
    `<div class="doc-toc__rail"><div class="doc-toc__box"><p class="doc-toc__title">On this page</p>\n${list}\n</div></div>\n</nav>\n${html.slice(at)}`;
}

// -------------------------------------------------------------------- liquid

const engine = new Liquid({
  root: [path.join(ROOT, "_includes")],
  extname: "",
  jekyllInclude: true,      // {% include x.html k=v %} and include.k
  dynamicPartials: false,   // unquoted include file names, as in Jekyll
  strictFilters: false,
  strictVariables: false,
  timezoneOffset: 0,        // CI builds in UTC; so did the Jekyll deploy
});

const relativeUrl = (input) => {
  if (input == null) return "";
  const s = String(input);
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) return s;
  const base = (config.baseurl || "").replace(/\/+$/, "");
  return `${base}/${s.replace(/^\/+/, "")}`;
};
const pad = (n) => String(n).padStart(2, "0");
const toDate = (v) => (v instanceof Date ? v : new Date(v));
engine.registerFilter("relative_url", relativeUrl);
engine.registerFilter("absolute_url", (s) => String(config.url || "").replace(/\/+$/, "") + relativeUrl(s));
engine.registerFilter("jsonify", (v) => JSON.stringify(v === undefined ? null : v));
engine.registerFilter("date_to_xmlschema", (v) => {
  const d = toDate(v);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+00:00`;
});
engine.registerFilter("xml_escape", (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"));
engine.registerFilter("group_by", (arr, prop) => {
  const groups = new Map();
  for (const it of arr || []) {
    const k = it?.[prop] ?? "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  return [...groups].map(([name, items]) => ({ name, items, size: items.length }));
});

const layouts = new Map();
for (const f of fs.readdirSync(path.join(ROOT, "_layouts"))) {
  const d = readDoc(path.join(ROOT, "_layouts", f)) || { fm: {}, body: fs.readFileSync(path.join(ROOT, "_layouts", f), "utf8") };
  layouts.set(f.replace(/\.html$/, ""), d);
}

async function renderPage(doc, site) {
  const page = doc.page;
  let content = await engine.parseAndRender(doc.body, { site, page, layout: {} });
  if (doc.markdown) {
    // kramdown reads `markdown="1"` on an HTML block as "parse my contents as
    // Markdown" and then removes the attribute. CommonMark ends an HTML block
    // at a blank line, so contents that follow one are already parsed; for an
    // opening tag with content directly beneath it (methodology.md §1.7) the
    // blank line kramdown implies is inserted first. A following </div> still
    // ends the paragraph: block-level HTML may interrupt a paragraph.
    content = content.replace(/(<[a-zA-Z][^>]*\smarkdown="(?:1|block)"[^>]*>)[ \t]*\n(?![ \t]*\n)/g, "$1\n\n");
    const env = {};
    content = md.render(content, env)
      .replace(/\s+markdown="(?:1|block|span)"/g, "")
      // kramdown writes table alignment as `text-align: left`.
      .replace(/style="text-align:(left|right|center)"/g, 'style="text-align: $1"')
      // kramdown puts a non-breaking space in an empty table cell, which
      // makes the cell non-empty for `empty-cells` and borders.
      .replace(/(<(t[hd])(?: [^>]*)?>)(<\/\2>)/g, "$1\u00a0$3");
    if (page.toc) content = withContents(content, env.headings, doc.rel);
  }
  let name = page.layout;
  const seen = new Set();
  while (name && name !== "null" && name !== "none") {
    if (seen.has(name)) throw new Error(`layout loop at ${name} in ${doc.rel}`);
    seen.add(name);
    const L = layouts.get(name);
    if (!L) throw new Error(`unknown layout "${name}" in ${doc.rel}`);
    content = await engine.parseAndRender(L.body, { site, page, layout: L.fm, content });
    name = L.fm.layout;
  }
  return content;
}

// ---------------------------------------------------------------------- data

function loadData(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    const abs = path.join(dir, f);
    const key = f.replace(/\.(ya?ml|json)$/, "");
    if (fs.statSync(abs).isDirectory()) out[f] = loadData(abs);
    else if (/\.ya?ml$/.test(f)) out[key] = yaml.load(fs.readFileSync(abs, "utf8"));
    else if (/\.json$/.test(f)) out[key] = JSON.parse(fs.readFileSync(abs, "utf8"));
  }
  return out;
}

// --------------------------------------------------------------------- build

// Options are read when build() is called, not when this module loads, so a
// caller (test/pages-router.mjs) can choose the output directory and pin the
// build time.
//
// target "pages" (default): dist/ for Cloudflare Pages, with the router bundle
// at _worker.js. target "worker": the Worker's static assets (wrangler.jsonc
// assets.directory). Pages-only files (the publish manifest's only_pages,
// today just _worker.js) are not written, so the output passes
// `release-assets.mjs check-publish` and the Worker bundle never picks up a
// second worker script from its assets directory.
export const TARGETS = ["pages", "worker"];
export async function build({
  out = process.env.SITE_OUT || "dist",
  time = process.env.SITE_TIME,
  target = process.env.SITE_TARGET || "pages",
  config: configFiles = process.env.SITE_CONFIG || "_config.yml",
  force = process.env.SITE_OUT_FORCE === "1",
} = {}) {
  if (!TARGETS.includes(target)) throw new Error(`unknown build target ${JSON.stringify(target)} (${TARGETS.join(" | ")})`);
  const OUT = path.resolve(ROOT, out);
  const refused = outputProblem(OUT, { force });
  if (refused) throw new Error(`refusing to build into ${OUT}: ${refused}`);
  config = loadConfig(configFiles);
  EXCLUDE = new Set([...(config.exclude || []), ...PUBLIC_EXCLUDE]);
  const BUILD_TIME = time ? new Date(time) : new Date();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  const site = { ...config, time: BUILD_TIME, data: loadData(path.join(ROOT, "_data")), pages: [] };
  const docs = [];
  const statics = [];

  for (const rel of walk(ROOT)) {
    const abs = path.join(ROOT, rel);
    const parsed = hasFrontMatter(abs) ? readDoc(abs) : null;
    if (!parsed) { statics.push(rel); continue; }
    const fm = { ...defaultsFor(rel, "pages"), ...parsed.fm };
    const url = urlFor(rel, fm);
    const page = { ...fm, url, path: rel, name: path.basename(rel) };
    docs.push({ rel, page, body: parsed.body, markdown: rel.endsWith(".md"), out: outPathFor(url) });
    site.pages.push(page);
  }

  // Collections. Only `audits` exists; its permalink is /audits/:path/.
  for (const [name, c] of Object.entries(config.collections || {})) {
    const dir = path.join(ROOT, `_${name}`);
    site[name] = [];
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).sort()) {
      const parsed = readDoc(path.join(dir, f));
      if (!parsed) continue;
      const rel = `_${name}/${f}`;
      const fm = { ...defaultsFor(rel, name), ...parsed.fm };
      const slug = f.replace(/\.[^.]+$/, "");
      const url = (fm.permalink || c.permalink || `/${name}/:path/`).replace(":path", slug);
      const page = { ...fm, url, path: rel, collection: name, slug,
        date: fm.date ? toDate(fm.date) : BUILD_TIME };
      site[name].push(page);
      if (c.output) docs.push({ rel, page, body: parsed.body, markdown: f.endsWith(".md"), out: outPathFor(url) });
    }
  }

  for (const d of docs) {
    const html = await renderPage(d, site);
    d.page.content = html;
    const dest = path.join(OUT, d.out);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, html);
  }

  for (const rel of statics) {
    const dest = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dest);
  }

  // jekyll-feed. No _posts exist, so this is the empty Atom feed it produced.
  // Also used inside attribute values, so quotes are escaped too.
  const xmlEsc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  const iso = (d) => `${d.toISOString().slice(0, 19)}+00:00`;
  fs.writeFileSync(path.join(OUT, "feed.xml"),
    `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${xmlEsc(config.lang || "en_US")}">` +
    `<link href="${xmlEsc(config.url)}/feed.xml" rel="self" type="application/atom+xml" />` +
    `<link href="${xmlEsc(config.url)}/" rel="alternate" type="text/html" hreflang="${xmlEsc(config.lang || "en_US")}" />` +
    `<updated>${iso(BUILD_TIME)}</updated><id>${xmlEsc(config.url)}/feed.xml</id>` +
    `<title type="html">${xmlEsc(config.title)}</title><subtitle>${xmlEsc(config.description)}</subtitle></feed>`);

  // The Pages router (functions-src/pages-router.js), bundled with the shared
  // header module into the single-file advanced-mode worker Pages expects.
  // Pages only: in the Worker's assets it would be a stray worker script.
  if (target === "pages") {
    const { build: esbuild } = await import("esbuild");
    await esbuild({
      entryPoints: [path.join(ROOT, "functions-src/pages-router.js")],
      outfile: path.join(OUT, "_worker.js"),
      bundle: true, format: "esm", platform: "neutral", target: "es2022",
      minify: false, legalComments: "none", logLevel: "warning",
    });
  }

  // The developer sandbox (#798): its own page, script and styles, on
  // synthetic data in the visitor's browser. Written only when it is on.
  if (config.developer_sandbox === true) {
    const { sandboxFiles } = await import("./developer-sandbox/page.mjs");
    const dir = path.join(OUT, "developers", "sandbox");
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, , body] of await sandboxFiles()) fs.writeFileSync(path.join(dir, name), body);
  }

  // The chain history sandbox (#1883), in the same way. Written only when it is on.
  if (config.history_sandbox === true) {
    const { historySandboxFiles } = await import("./history-sandbox/page.mjs");
    const dir = path.join(OUT, "developers", "chain-history");
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, , body] of await historySandboxFiles()) fs.writeFileSync(path.join(dir, name), body);
  }

  // Identifies this build to the production canary (scripts/smoke.mjs) and
  // to scripts/verify-pages.mjs.
  const release = releaseIdentity();
  fs.writeFileSync(path.join(OUT, "release.json"),
    JSON.stringify({ ...release, built_at: BUILD_TIME.toISOString() }) + "\n");

  // Nothing outside the publish manifest may reach dist/ (see below).
  const files = listFiles(OUT);
  const unexpected = checkPublishManifest(files, undefined, target);
  if (unexpected.length)
    throw new Error(`${path.basename(OUT)}/ holds files outside the publish manifest (scripts/publish-manifest.json, target ${target}): ${unexpected.slice(0, 10).join(", ")}`);

  return { pages: docs.length, statics: statics.length, out: OUT, release, files: files.length, target };
}

// ---------------------------------------------------------------- output guard
//
// build() empties its output directory first, recursively. SITE_OUT=.. would
// otherwise delete the checkout's parent, SITE_OUT=. the checkout and
// SITE_OUT=assets a source directory. Allowed without question: the
// gitignored build outputs inside the checkout (dist, _site, test-dist-*) and
// a directory strictly inside the system temp dir or $RUNNER_TEMP. Anything
// else needs force (SITE_OUT_FORCE=1 / --force-out). Never, even forced: the
// filesystem root, the home directory, the checkout or one of its parents.
const OUTPUT_NAMES = /^(dist|_site|test-dist-[\w.-]+)$/;
const inside = (child, parent) => {
  const r = path.relative(parent, child);
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
};
export function outputProblem(out, { force = false, root = ROOT, env = process.env } = {}) {
  const OUT = path.resolve(root, out);
  if (OUT === path.parse(OUT).root) return "it is the filesystem root";
  const home = os.homedir();
  if (home && OUT === path.resolve(home)) return "it is the home directory";
  if (OUT === root) return "it is the repository root";
  if (inside(root, OUT)) return "it contains the repository";
  if (inside(OUT, root)) {
    const top = path.relative(root, OUT).split(path.sep)[0];
    if (OUTPUT_NAMES.test(top) || force) return null;
    return `it is inside the repository but not a build output (dist, _site, test-dist-*); set SITE_OUT_FORCE=1 to build there anyway`;
  }
  const temps = [os.tmpdir(), env.RUNNER_TEMP].filter(Boolean).map((t) => path.resolve(t));
  if (temps.some((t) => inside(OUT, t)) || force) return null;
  return `it is outside the repository and outside the temp directory (${temps.join(", ")}); set SITE_OUT_FORCE=1 to build there anyway`;
}

// ---------------------------------------------------------------- release identity
//
// One build revision: the commit that was checked out and built. On a
// pull_request run that is GitHub's merge commit, NOT the PR head, so the
// workflow passes `git rev-parse HEAD` as RELEASE_SHA and the PR head as
// RELEASE_HEAD_SHA. RELEASE_SHA wins over GITHUB_SHA: on pull_request events
// GITHUB_SHA is also the merge commit, but RELEASE_SHA is what the workflow
// verified against the checkout, so it is the one release.json, Wrangler's
// commit metadata and the verifier all share.
const FULL_SHA = /^[0-9a-f]{40}$/;
export function releaseIdentity(env = process.env) {
  const sha = env.RELEASE_SHA || env.GITHUB_SHA || null;
  const head = env.RELEASE_HEAD_SHA || null;
  for (const [k, v] of [["RELEASE_SHA/GITHUB_SHA", sha], ["RELEASE_HEAD_SHA", head]])
    if (v !== null && !FULL_SHA.test(v)) throw new Error(`${k} must be a full 40-hex commit, got ${JSON.stringify(v)}`);
  return head && head !== sha ? { sha, head_sha: head } : { sha };
}

// ---------------------------------------------------------------- publish manifest
//
// PUBLIC_EXCLUDE is a denylist, so a new top-level file or directory would be
// published by default. The manifest is the allowlist that closes that gap:
// every top-level entry of dist/ must be listed, and no source-type file may
// appear at any depth. Publishing something new is then a reviewed change to
// scripts/publish-manifest.json. The Worker's assets build enforces the same
// manifest (scripts/release-assets.mjs check-publish), so both share
// scripts/publish-manifest.mjs; re-exported here for test/site-build.mjs.
export { checkPublishManifest };

// CLI: flags override the matching environment variables.
//   node scripts/build-site.mjs [--target pages|worker] [--out DIR]
//     [--config _config.yml,overlay.yml] [--force-out]
export function cliOptions(argv) {
  const opts = {};
  const names = { "--target": "target", "--out": "out", "--config": "config", "--time": "time" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    if (flag === "--force-out") { opts.force = true; continue; }
    if (!names[flag]) throw new Error(`unknown option ${a} (--target, --out, --config, --time, --force-out)`);
    const v = inline !== undefined ? inline : argv[++i];
    if (v === undefined || v === "") throw new Error(`${flag} needs a value`);
    opts[names[flag]] = v;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const t0 = Date.now();
  let r;
  try { r = await build(cliOptions(process.argv.slice(2))); }
  catch (e) { console.error(`build-site: ${e.message}`); process.exit(1); }
  console.log(`built ${r.pages} pages + ${r.statics} static files → ${path.relative(ROOT, r.out) || "."}/ (target ${r.target}) in ${Date.now() - t0}ms`);
}
