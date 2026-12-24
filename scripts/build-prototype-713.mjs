#!/usr/bin/env node
// Builds the #713 design boards into static prototype pages (#713).
//
//   node scripts/build-prototype-713.mjs          writes prototype/713/
//   node scripts/build-prototype-713.mjs --check  exits 1 if prototype/713/ is stale
//
// Source: docs/design/issue-713/pass{1,2,3,4,5}/*.dc.html and each canvas.json.
// Each board becomes prototype/713/<pass>/<Board>.html: its markup as a JSON
// tree, its Component class as an inline script, rendered in the browser by
// prototype/713/dc-lite.js. prototype/713/screens.html lists every screen.
//
// The pages are a research prototype with simulated data: every page carries
// noindex and a banner, robots.txt disallows /prototype/, and nothing links to
// them from the site navigation. Edit the boards, then rerun this script.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "docs/design/issue-713");
const OUT = path.join(ROOT, "prototype/713");
const PASSES = [
  { id: "pass1", canvas: "51GYGgS6yphZkZp9eHcY5d", name: "Pass 1 · prompts 00–06 and 08" },
  { id: "pass2", canvas: "Pf2TDCdGSNkda7Y4UmWFnP", name: "Pass 2 · prompts 07, 09–11 and tablet" },
  { id: "pass3", canvas: "KjGZjDsSMXfovPv2PaD3bc", name: "Pass 3 · prompts 12–26 and traceability" },
  // Session 06 named variants (#723 #726 #727 #732 #733 #734 #737). Editable in the repo only: no
  // Claude Design canvas was published for this pass, so it has no canvas id.
  { id: "pass4", canvas: null, name: "Pass 4 · S06 variants for prompts 07, 10, 11, 17–19, 22" },
  { id: "pass5", canvas: "WwbTwofCwtJLwZpPW23py2", name: "Pass 5 · gap closure for #716–#722, #724, #725, #728" },
];

// ------------------------------------------------------------------ parsing

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea"]);
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", middot: "·", times: "×", minus: "−", rarr: "→", larr: "←", copy: "©" };

export function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// A tokenizer that keeps the markup exactly as written. A browser's HTML parser
// would move <sc-for> out of <tbody> (foster parenting); this does not.
export function parse(html) {
  const root = ["#root", {}, []];
  const stack = [root];
  let i = 0;
  const top = () => stack[stack.length - 1];
  const pushText = (t) => {
    if (!t) return;
    const inPre = stack.some((n) => n[0] === "pre" || n[0] === "textarea");
    const s = decode(inPre ? t : t.replace(/\s+/g, " "));
    const kids = top()[2];
    if (typeof kids[kids.length - 1] === "string") kids[kids.length - 1] += s;
    else kids.push(s);
  };
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { pushText(html.slice(i)); break; }
    pushText(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) { const e = html.indexOf("-->", lt); i = e < 0 ? html.length : e + 3; continue; }
    if (html[lt + 1] === "/") {
      const e = html.indexOf(">", lt);
      const name = html.slice(lt + 2, e).trim();
      for (let k = stack.length - 1; k > 0; k--) if (stack[k][0] === name) { stack.length = k; break; }
      i = e + 1;
      continue;
    }
    const m = /^<([A-Za-z][\w:-]*)/.exec(html.slice(lt, lt + 64));
    if (!m) { pushText("<"); i = lt + 1; continue; }
    const tag = m[1];
    let j = lt + m[0].length;
    const attrs = {};
    let selfClose = false;
    for (;;) {
      while (/\s/.test(html[j])) j++;
      if (html[j] === ">") { j++; break; }
      if (html.startsWith("/>", j)) { selfClose = true; j += 2; break; }
      const an = /^[^\s=>/]+/.exec(html.slice(j))[0];
      j += an.length;
      while (/\s/.test(html[j])) j++;
      let val = "";
      if (html[j] === "=") {
        j++;
        while (/\s/.test(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") { const e = html.indexOf(q, j + 1); val = html.slice(j + 1, e); j = e + 1; }
        else { const v = /^[^\s>]+/.exec(html.slice(j))[0]; val = v; j += v.length; }
      }
      attrs[an] = decode(val);
    }
    const node = [tag, attrs, []];
    top()[2].push(node);
    i = j;
    if (RAW.has(tag.toLowerCase())) {
      const e = html.toLowerCase().indexOf(`</${tag.toLowerCase()}`, i);
      const body = html.slice(i, e);
      if (body) node[2].push(tag === "textarea" ? decode(body) : body);
      i = html.indexOf(">", e) + 1;
    } else if (!selfClose && !VOID.has(tag.toLowerCase())) stack.push(node);
  }
  return root[2];
}

function board(file) {
  const src = fs.readFileSync(file, "utf8");
  const title = decode((/<title>([\s\S]*?)<\/title>/.exec(src) || [, ""])[1].trim());
  const xdc = /<x-dc>([\s\S]*)<\/x-dc>/.exec(src)[1];
  const helmetM = /<helmet>([\s\S]*?)<\/helmet>/.exec(xdc);
  const helmet = helmetM ? helmetM[1].trim() : "";
  const body = helmetM ? xdc.replace(helmetM[0], "") : xdc;
  const tag = /<script type="text\/x-dc" data-dc-script(?: data-props='([^']*)')?>([\s\S]*?)<\/script>/.exec(src);
  if (!tag) throw new Error(`${file}: no data-dc-script`);
  const props = tag[1] ? JSON.parse(decode(tag[1])) : {};
  const defaults = {};
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("$")) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) { if ("default" in v) defaults[k] = v.default; }
    else defaults[k] = v;
  }
  return { title, helmet, tree: parse(body.trim()), code: tag[2].trim(), defaults };
}

// --------------------------------------------------------------- rewriting

function rewriteLinks(tree, pass) {
  const canvasPass = Object.fromEntries(PASSES.filter((p) => p.canvas).map((p) => [p.canvas, p.id]));
  const fix = (href) => {
    let m = /^([A-Za-z0-9_]+)\.dc\.html(\?[^#]*)?(#.*)?$/.exec(href);
    if (m) return `${m[1]}.html${m[2] || ""}${m[3] || ""}`;
    m = /^\.\.\/(pass[1-5])\/([A-Za-z0-9_]+)\.dc\.html(#.*)?$/.exec(href);
    if (m) return `../${m[1]}/${m[2]}.html${m[3] || ""}`;
    m = /^https:\/\/claude\.ai\/artifact\/([A-Za-z0-9]+)(?:#artboard-([A-Za-z0-9_-]+))?$/.exec(href);
    if (m && canvasPass[m[1]]) {
      const to = canvasPass[m[1]];
      const file = m[2] ? `${m[2]}.html` : "Main.html";
      return to === pass ? file : `../${to}/${file}`;
    }
    return href;
  };
  const walk = (n) => {
    if (typeof n === "string") return;
    if (n[0] === "a" && n[1].href) n[1].href = fix(n[1].href);
    n[2].forEach(walk);
  };
  tree.forEach(walk);
}

function imports(tree, out = new Set()) {
  const walk = (n) => {
    if (typeof n === "string") return;
    if (n[0] === "dc-import") out.add(n[1].name);
    n[2].forEach(walk);
  };
  tree.forEach(walk);
  return out;
}

const json = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function script(code, file) {
  if (/<\/script/i.test(code)) throw new Error(`${file}: component code contains </script`);
  return code;
}

const BAR = `<style>
.p713-bar{position:sticky;top:0;z-index:50;display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;padding:8px 16px;background:#1C1A0C;border-bottom:1px solid #6B5A0A;color:#FDE68A;font:14px/1.4 Inter,system-ui,sans-serif}
.p713-bar a{color:#FDE68A;min-height:32px;display:inline-flex;align-items:center}
.p713-stage{padding:16px 0}
html{scroll-padding-top:64px}
@media (max-width:760px){.p713-bar{position:static}html{scroll-padding-top:0}}
.p713-fixed{margin:0 auto;width:max-content}
.p713-fixed.p713-phone{max-width:100%}
.p713-fixed.p713-phone>*{max-width:100%}
.p713-stage.p713-wide{overflow-x:auto;position:relative}
.p713-stage.p713-wide:focus-visible,:where(#dc-root div:focus-visible){outline:2px solid #00F5FF;outline-offset:-2px}
</style>`;

const styles = (helmet) => helmet.match(/<style\b[\s\S]*?<\/style>/g) || [];

function page({ pass, name, b, meta, deps }) {
  // reflow: the board sizes itself (max-width) instead of being drawn at a fixed width.
  // Phone frames reflow to the viewport (320 CSS px check); a desktop or tablet
  // frame scrolls inside its own focusable stage, never the document.
  const fixed = meta.expand !== "fill" && !meta.reflow;
  const wide = !fixed || meta.w > 430;
  const defs = deps.map((d) => `<script>DC.define(${json(d.name)}, (function () {\n${script(d.b.code, d.name)}\nreturn Component;\n})(), ${json(d.b.tree)}, ${json(d.b.defaults)});</script>`).join("\n");
  // A board that only frames another one also needs the styles that board declares
  // (focus ring, hover, reduced motion). The framing board's own rules come last.
  const own = new Set(styles(b.helmet));
  const depStyles = [...new Set(deps.flatMap((d) => styles(d.b.helmet)))].filter((x) => !own.has(x));
  const helmet = [...depStyles, b.helmet].filter(Boolean).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(b.title || name)} · #713 prototype</title>
${helmet}
${BAR}
</head>
<body>
<div class="p713-bar" role="note"><strong>Research prototype</strong><span>Simulated data · not the DeFi Scoring product · issue #713</span><a href="../screens.html">All prototype screens</a><a href="Main.html">${esc(PASSES.find((p) => p.id === pass).name.split(" · ")[0])} hub</a></div>
<main class="p713-stage${wide ? " p713-wide" : ""}" aria-label="${esc(meta.title || b.title)}"${wide ? ' tabindex="0"' : ""}><div id="dc-root"${fixed ? ` class="p713-fixed${meta.w <= 430 ? " p713-phone" : ""}" style="width: ${meta.w}px"` : ""}></div></main>
<script src="../dc-lite.js"></script>
<script>DC.links(${json(Object.fromEntries(PASSES.filter((p) => p.canvas).map((p) => [p.canvas, p.id])))}, ${json(pass)});</script>
${defs}
<script>DC.define(${json(name)}, (function () {\n${script(b.code, name)}\nreturn Component;\n})(), ${json(b.tree)}, ${json(b.defaults)});
DC.mount(${json(name)}, document.getElementById("dc-root"));</script>
</body>
</html>
`;
}

function kindOf(meta) {
  if (meta.expand === "fill" || meta.w > 900) return "Desktop page";
  if (meta.w > 430) return "Tablet";
  return `Phone ${meta.w}`;
}

function indexPage(listing) {
  const sections = listing.map(({ pass, pages }) => `<section aria-labelledby="h-${pass.id}">
<h2 id="h-${pass.id}">${esc(pass.name)}</h2>
<p><a href="${pass.id}/Main.html">Start at the ${pass.id.replace("pass", "pass ")} hub</a> · ${pass.canvas ? `<a href="https://claude.ai/artifact/${pass.canvas}">Design canvas</a>` : `Source boards in <code>docs/design/issue-713/${pass.id}/</code> (no canvas published)`}</p>
${pages.map((pg) => `<h3>${esc(pg.name)}</h3>
<ul>${pg.boards.map((x) => `<li><a href="${pass.id}/${x.stem}.html">${esc(x.title)}</a> <span class="k">${esc(x.kind)}</span></li>`).join("")}</ul>`).join("\n")}
</section>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>#713 research prototype · all screens</title>
<style>
body{margin:0;background:#0A0A0A;color:#F5F5F5;font:16px/1.5 Inter,system-ui,sans-serif}
.wrap{max-width:960px;margin:0 auto;padding:24px 16px 64px}
a{color:#00F5FF}
h1{font-size:28px;margin:8px 0}
h2{font-size:22px;margin:32px 0 4px;border-top:1px solid #262626;padding-top:24px}
h3{font-size:16px;margin:16px 0 4px;color:#C4C4C4}
ul{margin:0;padding-left:20px}
li{margin:4px 0}
.k{color:#A3A3A3;font-size:14px}
.note{background:#1C1A0C;border:1px solid #6B5A0A;color:#FDE68A;border-radius:8px;padding:12px 16px}
</style>
</head>
<body>
<div class="wrap">
<h1>#713 research prototype</h1>
<p class="note">Every screen here is a design prototype with simulated data (Book North, client C-017). It is not the DeFi Scoring product, it is not wired to any backend, and nothing has been tested with people or devices. Values the owner has not decided appear as placeholders such as [NOT SET].</p>
<p>Each screen is built from its design board in <code>docs/design/issue-713/</code>. Buttons, tabs and scenario switches work; data never leaves the page. Add <code>?scenario=…</code> to a phone screen to open it in another declared state.</p>
${sections}
</div>
</body>
</html>
`;
}

// ------------------------------------------------------------------- build

export function buildAll() {
  const files = new Map();
  files.set("dc-lite.js", null); // hand-written, kept as is
  const listing = [];
  for (const pass of PASSES) {
    const dir = path.join(SRC, pass.id);
    const canvas = JSON.parse(fs.readFileSync(path.join(dir, "canvas.json"), "utf8"));
    const boards = {};
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".dc.html")).sort()) {
      const b = board(path.join(dir, f));
      rewriteLinks(b.tree, pass.id);
      boards[f.replace(/\.dc\.html$/, "")] = b;
    }
    const imported = new Set();
    for (const b of Object.values(boards)) imports(b.tree, imported);
    for (const [name, b] of Object.entries(boards)) {
      const meta = canvas.boards[`${name}.dc.html`] || { w: 1440, expand: "fill", title: b.title };
      const deps = [...imports(b.tree)].map((d) => ({ name: d, b: boards[d] }));
      for (const d of deps) if (!d.b) throw new Error(`${pass.id}/${name}: imports missing ${d.name}`);
      files.set(`${pass.id}/${name}.html`, page({ pass: pass.id, name, b, meta, deps }));
    }
    const pages = (canvas.pages || []).map((pg) => ({
      name: pg.name,
      boards: Object.entries(canvas.boards)
        .filter(([f, m]) => m.page === pg.id && !imported.has(f.replace(/\.dc\.html$/, "")) && boards[f.replace(/\.dc\.html$/, "")])
        .map(([f, m]) => ({ stem: f.replace(/\.dc\.html$/, ""), title: m.title || f, kind: kindOf(m) })),
    })).filter((pg) => pg.boards.length);
    listing.push({ pass, pages });
  }
  files.set("screens.html", indexPage(listing));
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const files = buildAll();
  const stale = [];
  for (const [rel, content] of files) {
    if (content === null) continue;
    const p = path.join(OUT, rel);
    const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    if (cur === content) continue;
    if (check) stale.push(rel);
    else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); }
  }
  // Pages whose board was deleted.
  for (const pass of PASSES) {
    const d = path.join(OUT, pass.id);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) if (!files.has(`${pass.id}/${f}`)) {
      if (check) stale.push(`${pass.id}/${f} (no board)`);
      else fs.rmSync(path.join(d, f));
    }
  }
  if (check && stale.length) {
    console.error(`prototype/713 is stale; run node scripts/build-prototype-713.mjs (${stale.length}): ${stale.slice(0, 8).join(", ")}`);
    process.exit(1);
  }
  console.log(check ? "prototype/713 is up to date" : `wrote prototype/713 (${files.size - 1} files)`);
}
