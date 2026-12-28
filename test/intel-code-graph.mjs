/* Symbol, import and dependency graph of a pinned commit (INT-032, #1100).
 * A hand-written graph oracle, adversarial source, and a cross-check against
 * esbuild over this checkout's HEAD; offline, nothing parsed is executed.
 *   node --import ./test/lib/net-guard.mjs test/intel-code-graph.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { parseModule, tokenize, PARSER } from "../tools/intel/code/js-parse.mjs";
import { buildGraph, validateGraph, structuralExtractor, parseLiquid, cycles, main as cli, SCHEMA, LIQUID_PARSER } from "../tools/intel/code/graph.mjs";
import { memorySnapshot as memory } from "../tools/intel/code/snapshot.mjs";
import { pinnedSnapshot } from "../tools/intel/code/repo-index.mjs";
import { build, update, digest, validateIndex, canonical, sha256 } from "../tools/intel/code/index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const memorySnapshot = (files, commit = "c".repeat(40)) => memory(commit, files);
const eq = (a, b) => canonical(a) === canonical(b);
const same = (name, got, want) => check(name, eq(got, want), { got, want });
const at = (s) => `${s.start.line}:${s.start.col}-${s.end.line}:${s.end.col}`;
const syms = (src) => parseModule(src).symbols.map((s) => `${s.kind} ${s.name} ${at(s)}${s.exported ? " exported" : ""}`);
const imps = (src) => parseModule(src).imports.map((i) => `${i.kind} ${i.specifier}`);

same("parser: a property named like an operator, or async, ends its statement at the line break", [
  imps("const run = cfg.delete\nimport { q } from './b.js'\n"), imps("const run = cfg?.in\nimport { q } from './b.js'\n"), parseModule("let async\nexport const z = 1\n").exports.length, imps("const run = typeof\nimport('./b.js')\n")],
  [["static ./b.js"], ["static ./b.js"], 1, ["dynamic ./b.js"]]);
// ---------------- the graph oracle ----------------
// Every expected value below is written by hand from the source text.
const FIXTURE = {
  "package.json": '{"name":"fixture","dependencies":{"left-pad":"1.0.0","@scope/pkg":"1.0.0"}}\n',
  "src/core.js": "export function calc(x) {\n  return x * 2;\n}\nexport const RATE = 3;\nexport default class Engine {\n  run() { return RATE; }\n}\n",
  "src/barrel.js": 'export { calc as compute, default as Engine } from "./core.js";\nexport * from "./extra/index.js";\nexport * as core from "./core.js";\n',
  "src/extra/index.js": 'import { RATE as rate } from "../core.js";\nexport { rate as speed };\nexport const extra = 1;\n',
  "src/app.js": 'import { compute as c, Engine, speed, extra, nothing, core } from "./barrel";\nimport * as all from "./barrel.js";\nimport pad from "left-pad";\nimport { x } from "@scope/pkg/sub";\nimport { readFile } from "node:fs/promises";\nexport const go = () => c(1);\n',
  // cycles: a → b → c → a (load time), self import, d ⇄ e only through import()
  "cyc/a.js": 'import { b } from "./b.js";\nexport const a = 1;\n',
  "cyc/b.js": 'import { c } from "./c.js";\nexport const b = 1;\n',
  "cyc/c.js": 'export { a as c } from "./a.js";\n',
  "cyc/self.js": 'import { me } from "./self.js";\nexport { me };\n',
  "cyc/d.js": 'import "./e.js";\n',
  "cyc/e.js": 'export const later = () => import("./d.js");\n',
  "cyc/leaf.js": 'import "./a.js";\n',
  // re-export cycle, and two stars that disagree
  "amb/p.js": 'export * from "./q.js";\nexport const onlyP = 1;\n',
  "amb/q.js": 'export * from "./p.js";\nexport const onlyQ = 1;\n',
  "amb/one.js": "export const dup = 1;\n",
  "amb/two.js": "export const dup = 2;\n",
  "amb/both.js": 'export * from "./one.js";\nexport * from "./two.js";\n',
  "amb/use.js": 'import { onlyP, onlyQ, ghost } from "./p.js";\nimport { dup } from "./both.js";\n',
  // unresolved, each for its own reason
  "bad/u.js": 'import a from "./missing.js";\nimport b from "undeclared-lib";\nimport c from "../../outside.js";\nimport d from "https://example.invalid/m.js";\nimport e from "#internal";\nconst f = import("./" + name);\nconst g = import(`./${name}.js`);\n',
  "cjs/lib.cjs": "function one() {}\nmodule.exports = { one, two: one, three() {} };\n",
  "cjs/use.js": 'import lib from "./lib.cjs";\nconst { one } = require("./lib.cjs");\n',
  "_layouts/base.html": "<body>{% include nav.html %}{{ content }}</body>\n",
  "_includes/nav.html": "<nav></nav>\n",
  "index.html": "---\ntitle: x\nlayout: base\n---\n{% raw %}{% include raw.html %}{% endraw %}\n{% include gone.html %}\n",
  "README.md": "Use {% include nav.html %} in a page.\n",
};
const g = buildGraph(memorySnapshot(FIXTURE, "a".repeat(40)));
{
  check("graph: schema, provisional candidate, commit, parser versions", g.schema === SCHEMA && g.status === "provisional" && g.admission === "candidate" && g.commit === "a".repeat(40) && eq(g.parsers, [PARSER, LIQUID_PARSER]), g.parsers);
  // A destructured declarator starts at its bracket when the statement has more than one.
  same("parser: destructuring next to another declarator", syms("const { A, B } = f(), C = 2;\nlet q = 1, [a] = x;\n"),
    ["const A 1:7-1:20", "const B 1:7-1:20", "const C 1:23-1:27", "let q 2:5-2:9", "let a 2:12-2:18"]);
  check("graph: structurally valid, digest over the content", validateGraph(g).length === 0, validateGraph(g));
  check("graph: every parsed file names its parser and version", g.files["src/app.js"].parser === `${PARSER.name}@${PARSER.version}` && g.files["index.html"].parser === `${LIQUID_PARSER.name}@${LIQUID_PARSER.version}`);
  same("oracle: resolved edges", g.edges.map((e) => `${e.from}:${e.line} ${e.kind} ${e.to}`).sort(), [
    "src/barrel.js:1 reexport src/core.js", "src/barrel.js:2 reexport src/extra/index.js", "src/barrel.js:3 reexport src/core.js",
    "src/extra/index.js:1 static src/core.js", "src/app.js:1 static src/barrel.js", "src/app.js:2 static src/barrel.js",
    "cyc/a.js:1 static cyc/b.js", "cyc/b.js:1 static cyc/c.js", "cyc/c.js:1 reexport cyc/a.js", "cyc/self.js:1 static cyc/self.js",
    "cyc/d.js:1 static cyc/e.js", "cyc/e.js:1 dynamic cyc/d.js", "cyc/leaf.js:1 static cyc/a.js",
    "amb/p.js:1 reexport amb/q.js", "amb/q.js:1 reexport amb/p.js", "amb/both.js:1 reexport amb/one.js", "amb/both.js:2 reexport amb/two.js",
    "amb/use.js:1 static amb/p.js", "amb/use.js:2 static amb/both.js",
    "cjs/use.js:1 static cjs/lib.cjs", "cjs/use.js:2 require cjs/lib.cjs",
    "_layouts/base.html:1 include _includes/nav.html", "index.html:3 layout _layouts/base.html",
  ].sort());
  same("oracle: unresolved edges, each with its reason", g.unresolved.map((u) => `${u.from}:${u.line} ${u.kind} ${u.specifier} ${u.reason}`).sort(), [
    "bad/u.js:1 static ./missing.js not-found", "bad/u.js:2 static undeclared-lib undeclared-package", "bad/u.js:3 static ../../outside.js outside-repository",
    "bad/u.js:4 static https://example.invalid/m.js url", "bad/u.js:5 static #internal subpath-import",
    "bad/u.js:6 dynamic null computed", "bad/u.js:7 dynamic null computed", "index.html:6 include /_includes/gone.html not-found",
  ].sort());
  same("oracle: external modules", g.external, [
    { kind: "builtin", name: "node:fs/promises", used_by: ["src/app.js"] }, { kind: "package", name: "@scope/pkg", used_by: ["src/app.js"] }, { kind: "package", name: "left-pad", used_by: ["src/app.js"] },
  ]);
  const origin = (file, local) => { const b = g.bindings.find((x) => x.in === file && x.local === local); const o = b?.origin; return o ? [o.status, o.path, o.symbol].filter(Boolean).join(" ") : null; };
  same("oracle: aliases trace to the real definition", Object.fromEntries(["c", "Engine", "speed", "extra", "core", "all", "nothing"].map((n) => [n, origin("src/app.js", n)])), {
    c: "defined src/core.js calc", Engine: "defined src/core.js Engine", speed: "defined src/core.js RATE", extra: "defined src/extra/index.js extra",
    core: "namespace src/core.js", all: "namespace src/barrel.js", nothing: "missing",
  });
  same("oracle: names through a re-export cycle resolve or are missing; disagreeing stars are ambiguous", ["onlyP", "onlyQ", "ghost", "dup"].map((n) => origin("amb/use.js", n)), ["defined amb/p.js onlyP", "defined amb/q.js onlyQ", "missing", "ambiguous"]);
  same("oracle: a name that only re-exports itself is a cycle, not a definition", origin("cyc/self.js", "me"), "cycle");
  same("oracle: the default import of a CommonJS module is module.exports", origin("cjs/use.js", "lib"), "defined cjs/lib.cjs module.exports");
  same("oracle: load-time cycles", g.cycles.load_time, [["amb/p.js", "amb/q.js"], ["cyc/a.js", "cyc/b.js", "cyc/c.js"], ["cyc/self.js"]]);
  same("oracle: cycles that exist only through import() are listed apart", g.cycles.any.filter((c) => !g.cycles.load_time.some((l) => eq(l, c))), [["cyc/d.js", "cyc/e.js"]]);
  check("oracle: a README without front matter is not a Jekyll page", g.files["README.md"].imports.length === 0 && g.files["README.md"].language === "other");
}

// ---------------- spans ----------------
{
  same("spans: declarations, line:col of first and last character", syms("export function f(a = {}) {\n  return a;\n}\nconst x = 1, y = {\n  z: 2,\n};\nexport default class K {}\nlet w\nasync function* gen() {}\n"), [
    "function f 1:1-3:1 exported", "const x 4:7-4:11", "const y 4:14-6:1", "class K 7:1-7:25 exported", "let w 8:1-8:5", "function gen 9:1-9:24",
  ]);
  same("spans: automatic semicolon insertion and continued lines", syms("const a = 1\nconst b = [1]\n  .map((v) => v)\nconst c = a ||\n  b\nfoo()\nconst d = `\n${a}\n`\n"), ["const a 1:1-1:11", "const b 2:1-3:16", "const c 4:1-5:3", "const d 7:1-9:1"]);
  same("spans: destructuring binds every name, not property keys", parseModule("const { a, b: c, d: { e = 5 }, ...rest } = o, [f, , g = h] = p;\n").symbols.map((s) => s.name).sort(), ["a", "c", "e", "f", "g", "rest"]);
  const cls = parseModule("class A extends mix(B, { x: 1 }) {\n  static #n = 1;\n  static { init(); }\n  get v() { return 1; }\n  static async *it() {}\n  get() {}\n  field = () => { method(); };\n  [computed]() {}\n  last() {}\n}\n").symbols[0];
  same("spans: class members with kind and static", cls.members.map((m) => `${m.static ? "static " : ""}${m.kind} ${m.name} ${at(m)}`), ["get v 4:3-4:23", "static method it 5:3-5:23", "method get 6:3-6:10", "method last 9:3-9:11"]);
  same("spans: columns count UTF-16 units; CRLF and a byte-order mark are handled", syms("\ufeffconst é = '😀'; const z = 1;\r\nconst q = 2;\r\n"), ["const é 1:2-1:16", "const z 1:18-1:29", "const q 2:1-2:12"]);
  same("anonymous default export is a symbol named default", syms("export default () => 1;\n"), ["default default 1:1-1:23 exported"]);
  same("nested declarations are not module symbols", syms("if (x) { function inner() {} }\nfoo(() => { const n = 1; });\n{ class C {} }\nfunction top() { function deep() {} }\n"), ["function top 4:1-4:37"]);
}

{
  const umd = parseModule('(function (root, factory) {\n  if (typeof module === "object" && module.exports) module.exports = factory();\n  else root.X = factory();\n})(this, () => ({}));\n');
  check("a UMD wrapper is a CommonJS module with a default export", umd.module === "cjs" && eq(umd.exports, [{ name: "default", local: null, cjs: true }]), umd);
}

// ---------------- adversarial source ----------------
{
  same("adversarial: import-looking text in strings, comments, templates and regular expressions is not an import",
    imps('// import "./c1.js"\n/* import "./c2.js" */\nconst a = \'import "./s.js"\';\nconst b = `import "./t.js"`;\nconst r = /import "\\.\\/r.js"/;\nconst q = `${"x"} require("./u.js") ${a}`;\nimport "./real.js";\n'), ["static ./real.js"]);
  same("adversarial: import() inside a template substitution is an import", imps("const a = `a ${await import('./in.js')} b ${`${require('./deep.js')}`}`;\n"), ["dynamic ./in.js", "require ./deep.js"]);
  same("adversarial: division and regular expressions are told apart", imps('const a = b / c; import("./1.js"); const d = e / f;\nif (x) /"/.test(y); import("./2.js");\nconst h = (i) / 2; import("./3.js"); const j = k[0] / 1;\nconst l = /[/"]/g; import("./4.js");\nx++ / 2; import("./5.js") / 1;\n'), ["dynamic ./1.js", "dynamic ./2.js", "dynamic ./3.js", "dynamic ./4.js", "dynamic ./5.js"]);
  same("adversarial: member calls, methods and metadata named import or require are not imports", imps('a.require("./x"); loader.import("./y"); a?.require("./z"); class R { require(p) { return p; } }\nconst u = import.meta.url;\n'), []);
  same("escapes in a specifier are decoded", imps('import "./\\x61\\u0062\\u{63}.js";\n'), ["static ./abc.js"]);
  same("comments and line breaks inside an import", parseModule('import /* a */ d, {\n  x as y, // z\n  "odd name" as odd,\n} from // f\n  "./m.js" with { type: "json" };\n').imports.map((i) => ({ s: i.specifier, b: i.bindings, at: at(i) })), [{ s: "./m.js", b: [{ imported: "default", local: "d" }, { imported: "x", local: "y" }, { imported: "odd name", local: "odd" }], at: "1:1-5:33" }]);
  same("a second argument to import() keeps the literal specifier", imps('import("./d.json", { with: { type: "json" } });\n'), ["dynamic ./d.json"]);
  const marker = path.join(os.tmpdir(), `intel-code-graph-ran-${process.pid}`);
  const evil = `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nprocess.exit(97);\nthrow new Error("ran");\n`;
  buildGraph(memorySnapshot({ "evil.js": evil, "evil.mjs": evil }));
  check("adversarial: source with side effects is parsed, never run", !fs.existsSync(marker));
  const proto = buildGraph(memorySnapshot({ "a.js": 'import { constructor, __proto__ as p, toString } from "./b.js";\nexport const hasOwnProperty = 1;\n', "b.js": "export const y = 1;\n" }));
  check("adversarial: names of Object.prototype members resolve as missing", proto.bindings.length === 3 && proto.bindings.every((b) => b.origin.status === "missing") && validateGraph(proto).length === 0, proto.bindings);
  const broken = ["const a = 'x", "`${", "/* open", "}}}}", "((((", "import {", "import { a } fro", "export", "export {", "class", "class {", "function", "const {", "const [", "x = /abc", "\u0000\u0001", "import(", "a?.b?.", "\\", "#", "export default", "import * as", "const {a:{b", "class A { get", "class A { static", "`a${`b${"];
  const threw = broken.filter((s) => { try { parseModule(s); return false; } catch { return true; } });
  check(`adversarial: ${broken.length} malformed inputs never throw`, threw.length === 0, threw);
  check("adversarial: malformed input is reported, with a position", ["const a = 'x", "`${", "/* open", "}}}}", "(((("].every((s) => { const e = parseModule(s).errors; return e.length && e[0].line === 1; }));
  // Seeded truncation and splicing of a real module: total, and spans stay ordered.
  const src = fs.readFileSync(path.join(root, "tools/intel/code/js-parse.mjs"), "utf8");
  let seed = 7, bad = 0;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let i = 0; i < 150; i++) {
    const a = rnd(src.length), b = rnd(src.length);
    try { for (const s of parseModule(src.slice(0, a) + src.slice(b, b + 3000)).symbols) if (s.start.line > s.end.line) bad++; } catch { bad++; }
  }
  check("adversarial: 150 seeded splices of a real module neither throw nor invert a span", bad === 0, bad);
  const t0 = Date.now();
  parseModule("(".repeat(50000)); parseModule("`${".repeat(20000)); parseModule("/".repeat(50000)); parseModule("a.".repeat(50000)); parseModule("{".repeat(50000) + "}".repeat(50000));
  const deep = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`n${i}.js`, `export * from "./n${(i + 1) % 5000}.js";\n`]));
  const dn = Object.keys(deep);
  check("adversarial: deep nesting and a 5,000-file cycle finish without a stack overflow", cycles(dn, dn.map((n, i) => [n, `n${(i + 1) % 5000}.js`]))[0].length === 5000 && Date.now() - t0 < 10000, Date.now() - t0);
  same("liquid: raw and comment blocks, computed names and quoted front matter", parseLiquid("p.html", "---\nlayout: 'post'\n---\n{% comment %}{% include a.html %}{% endcomment %}\n{%- include b.html x=1 -%}\n{% include {{ page.w }}.html %}\n").imports.map((i) => `${i.kind} ${i.specifier}`), ["layout /_layouts/post.html", "include /_includes/b.html", "include null"]);
}

// ---------------- pinned snapshots, INT-035 integration, tampering ----------------
{
  const again = buildGraph(memorySnapshot(Object.fromEntries(Object.entries(FIXTURE).reverse()), "a".repeat(40)));
  check("reproducible: file order does not change the graph", again.graph_sha256 === g.graph_sha256);
  const t = structuredClone(g); t.edges[0].to = "nowhere.js";
  check("validate: a dangling edge and a changed graph are reported", validateGraph(t).some((e) => e.startsWith("dangling")) && validateGraph(t).includes("graph_sha256") && eq(validateGraph({}), ["schema"]));
  const before = Object.fromEntries(Object.entries(FIXTURE)), after = { ...before, "src/core.js": before["src/core.js"] + "export const more = 1;\n" };
  delete after["cyc/leaf.js"];
  const A = memorySnapshot(before, "a".repeat(40)), B = memorySnapshot(after, "b".repeat(40)), opt = { extractor: structuralExtractor };
  const ia = build(A, opt);
  check("INT-035 integration: structuralExtractor builds a valid code index", validateIndex(ia).length === 0 && ia.extractor.name === PARSER.name, validateIndex(ia));
  check("INT-035 integration: incremental update equals a clean rebuild", digest(update(ia, B, opt)) === digest(build(B, opt)));
  check("INT-035 integration: another version of the extractor rebuilds the whole index", digest(update(build(A, { extractor: { ...structuralExtractor, version: "0" } }), B, opt)) === digest(build(B, opt)));
  check("INT-035 integration: the index uses this extractor without being told", digest(build(B)) === digest(build(B, opt)));
}

// ---------------- this repository, checked against esbuild ----------------
{
  const snap = pinnedSnapshot(root, "HEAD");
  const G = buildGraph(snap);
  check(`this repository: ${Object.keys(G.files).length} files, ${G.edges.length} edges, valid, bound to its INT-031 index`, validateGraph(G).length === 0 && G.index.index_sha256 === snap.manifest().index_sha256);
  const js = Object.keys(G.files).filter((p) => G.files[p].language === "js" && snap.read(p).trim() !== "");
  check(`this repository: all ${js.length} JavaScript files parse without an error`, js.length > 500 && js.every((p) => G.files[p].errors.length === 0), js.filter((p) => G.files[p].errors.length).slice(0, 5));
  const bad = G.bindings.filter((b) => !["defined", "namespace", "external"].includes(b.origin.status));
  check(`this repository: every one of ${G.bindings.length} imported names traces to a definition`, G.bindings.length > 1000 && bad.length === 0, bad.slice(0, 5));

  // esbuild parses the same text (from the pinned blobs) as an independent oracle.
  const seen = new Map(js.map((p) => [p, new Set()])), exported = new Map();
  const oracle = { name: "oracle", setup(b) {
    b.onResolve({ filter: /.*/ }, (a) => (a.kind === "entry-point" ? { path: a.path.replace(/^\.\//, ""), namespace: "pin" } : (seen.get(a.importer)?.add(`${a.kind} ${a.path}`), { path: a.path, external: true })));
    b.onLoad({ filter: /.*/, namespace: "pin" }, (a) => ({ contents: snap.read(a.path), loader: "js" }));
  } };
  for (let i = 0; i < js.length; i += 300) {
    const r = await esbuild.build({ entryPoints: Object.fromEntries(js.slice(i, i + 300).map((p, n) => [`f${n}`, `./${p}`])), bundle: true, write: false, outdir: "/out", metafile: true, format: "esm", platform: "node", logLevel: "silent", treeShaking: false, plugins: [oracle] });
    for (const o of Object.values(r.metafile.outputs)) if (o.entryPoint) exported.set(o.entryPoint.replace(/^pin:/, ""), o.exports);
  }
  const KIND = { static: "import-statement", reexport: "import-statement", dynamic: "dynamic-import", require: "require-call" };
  const diffs = [], exportDiffs = [];
  for (const p of js) {
    const f = G.files[p], theirs = new Set([...seen.get(p)].filter((x) => !x.startsWith("require-resolve")));
    // In a module, `require` made with createRequire is a local function: esbuild leaves it alone, the graph records it.
    const local = f.module === "esm" && /\bcreateRequire\b/.test(snap.read(p));
    const mine = new Set(f.imports.filter((i) => i.specifier !== null && !(local && i.kind === "require")).map((i) => `${KIND[i.kind]} ${i.specifier}`));
    if (local) for (const x of [...theirs]) if (x.startsWith("require-call")) theirs.delete(x);
    if (!eq([...mine].sort(), [...theirs].sort())) diffs.push({ p, extra: [...mine].filter((x) => !theirs.has(x)), missing: [...theirs].filter((x) => !mine.has(x)) });
    if (f.module !== "cjs" && !eq([...new Set(f.exports.map((x) => x.name).filter((n) => n !== "*"))].sort(), [...(exported.get(p) ?? [])].sort())) exportDiffs.push(p);
  }
  check(`cross-check: imports of all ${js.length} files equal esbuild's`, exported.size === js.length && diffs.length === 0, diffs.slice(0, 4));
  check("cross-check: exported names of every ES module equal esbuild's", exportDiffs.length === 0, exportDiffs.slice(0, 5));

  // Each span, cut out of the file, is a complete declaration on its own.
  const jobs = [];
  for (const p of js) {
    const lines = snap.read(p).split("\n");
    const cut = (s) => { const a = lines.slice(s.start.line - 1, s.end.line); a[a.length - 1] = a[a.length - 1].slice(0, s.end.col); a[0] = a[0].slice(s.start.col - 1); return a.join("\n"); };
    for (const s of G.files[p].symbols) {
      const t = cut(s);
      jobs.push([p, s, /^(?:export|async|function|class|const|let|var)\b/.test(t) ? t : `var ${t}`]);
      for (const m of s.members ?? []) jobs.push([p, m, `class A extends B {${cut(m)}}`]);
    }
  }
  const wrong = [];
  for (let i = 0; i < jobs.length; i += 1000) await Promise.all(jobs.slice(i, i + 1000).map(([p, s, t]) => esbuild.transform(t, { logLevel: "silent" }).catch((e) => {
    // A method cut out of its class loses the private names it uses.
    if (!e.errors?.every((x) => /must be declared in an enclosing class/.test(x.text))) wrong.push(`${p}:${s.start.line} ${s.name}: ${e.errors?.[0]?.text}`);
  })));
  check(`cross-check: each of ${jobs.length} symbol spans is a complete declaration to esbuild`, jobs.length > 5000 && wrong.length === 0, wrong.slice(0, 5));
}

// ---------------- CLI, contract, docs ----------------
{
  const errs = [], io = { log: () => {}, err: (s) => errs.push(s) };
  check("cli: usage errors exit 2, an unknown revision exits 1, --out inside the repository is refused", cli([], io) === 2 && cli(["--bogus"], io) === 2 && cli(["--repo", root, "--rev", "no-such-rev"], io) === 1 && cli(["--repo", root, "--rev", "HEAD", "--include", "tools/intel/code/", "--out", path.join(root, "graph.json")], io) === 1 && !fs.existsSync(path.join(root, "graph.json")));
  const doc = fs.readFileSync(path.join(root, "docs/intel/code-graph.md"), "utf8");
  const reasons = ["computed", "empty", "outside-repository", "excluded", "out-of-scope", "not-found", "url", "subpath-import", "undeclared-package"];
  const code = fs.readFileSync(path.join(root, "tools/intel/code/graph.mjs"), "utf8");
  const used = [...new Set([...code.matchAll(/reason: "([a-z-]+)"/g)].map((m) => m[1]))].sort();
  same("doc: the reasons the code can give are the ones listed here", used, [...reasons].sort());
  check("doc names every unresolved reason, both parser versions, the test command and the limitations", reasons.every((r) => doc.includes("`" + r + "`")) && doc.includes(`${PARSER.name}@${PARSER.version}`) && doc.includes(`${LIQUID_PARSER.name}@${LIQUID_PARSER.version}`) && doc.includes("node --import ./test/lib/net-guard.mjs test/intel-code-graph.mjs") && /## Limitations/.test(doc));
  check("tokenize is a total function of the text", eq(tokenize("a / b"), tokenize("a / b")) && sha256(canonical(g.files)) === sha256(canonical(buildGraph(memorySnapshot(FIXTURE)).files)));
}

await esbuild.stop?.();
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-code-graph checks passed`);
process.exit(nfail ? 1 : 0);
