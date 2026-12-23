#!/usr/bin/env node
// Symbols, imports and dependency graph of one pinned commit (INT-032, #1100).
//
// Reads files only through an INT-031 snapshot (repo-index.mjs), so the graph
// covers exactly the indexed files of one commit, and nothing it reads is
// imported or executed. Output: intel.code-graph.v1.
//
//   node tools/intel/code/graph.mjs --rev <commit-ish> [--repo DIR] [--include a/,b/] [--out FILE]
//
// structuralExtractor implements the INT-035 extractor interface (name,
// version, extract(path, text)), so build(snapshot, { extractor:
// structuralExtractor }) replaces the regular-expression stand-in.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseModule, PARSER } from "./js-parse.mjs";
import { extract as referenceExtract, referenceExtractor } from "./extract.mjs";
import { canonical, candidates, sha256 } from "./index.mjs";
import { pinnedSnapshot, outsideRepo } from "./repo-index.mjs";

export const SCHEMA = "intel.code-graph.v1";
export const LIQUID_PARSER = Object.freeze({ name: "intel-liquid-includes", version: "1" });
const JS = /\.(?:mjs|cjs|js)$/;
const PAGE = /\.(?:html|md|xml|markdown)$/;
// Built-in names that resolve without the node: prefix. A fixed list, because
// the graph must not depend on the Node version that runs it.
const BUILTIN = new Set(("assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector module net os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib").split(" "));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- parsing

/** Jekyll edges: {% include x %}, {% include_relative x %}, front matter layout. */
export function parseLiquid(file, text) {
  const imports = [];
  const lineOf = (off) => text.slice(0, off).split("\n").length;
  const colOf = (off) => off - (text.lastIndexOf("\n", off - 1) + 1) + 1;
  const add = (kind, specifier, s, e) => imports.push({ specifier, kind, bindings: [], start: { line: lineOf(s), col: colOf(s) }, end: { line: lineOf(e - 1), col: colOf(e - 1) }, ...(specifier === null ? { computed: true } : {}) });
  const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const layout = fm && /^layout:[ \t]*(["']?)([\w./-]+)\1[ \t]*(?:#.*)?$/m.exec(fm[1]);
  if (layout && !["null", "none", "false"].includes(layout[2])) {
    const s = fm[0].indexOf(fm[1]) + layout.index;
    add("layout", `/_layouts/${layout[2]}${/\.\w+$/.test(layout[2]) ? "" : ".html"}`, s, s + layout[0].length);
  }
  // Tags inside {% raw %} or {% comment %} are text.
  const live = text.replace(/\{%-?\s*(raw|comment)\s*-?%\}[\s\S]*?\{%-?\s*end\1\s*-?%\}/g, (m) => m.replace(/[^\n]/g, " "));
  for (const m of live.matchAll(/\{%-?\s*(include|include_relative)\s+(?:"([^"]+)"|'([^']+)'|([^\s%]+))[\s\S]*?%\}/g)) {
    const name = m[2] ?? m[3] ?? m[4], computed = name.includes("{{") || name.includes("{%");
    add("include", computed ? null : m[1] === "include" ? `/_includes/${name}` : `./${name}`, m.index, m.index + m[0].length);
  }
  return { module: "liquid", symbols: [], imports: imports.sort((a, b) => a.start.line - b.start.line || a.start.col - b.start.col), exports: [], errors: [] };
}

/** { language, parser, ...structure } for a supported file, else null. */
export function parseFile(file, text) {
  if (JS.test(file)) return { language: "js", parser: PARSER, ...parseModule(text) };
  // Jekyll renders a page only if it has front matter; includes and layouts always.
  if (PAGE.test(file) && (/^_(?:includes|layouts)\//.test(file) || /^---[ \t]*\r?\n/.test(text))) return { language: "liquid", parser: LIQUID_PARSER, ...parseLiquid(file, text) };
  return null;
}

/**
 * The INT-035 extractor interface. JavaScript is parsed here; other files keep
 * the reference extractor's result (Markdown headings), and the version names
 * both, because either one changing must rebuild the index.
 */
export const structuralExtractor = Object.freeze({
  name: PARSER.name,
  version: `${PARSER.version}+${referenceExtractor.name}.${referenceExtractor.version}`,
  extract(file, text) {
    if (!JS.test(file)) return referenceExtract(file, text);
    const r = parseModule(text);
    return {
      language: "js",
      symbols: r.symbols.map((s) => ({ name: s.name, kind: s.kind, line: s.start.line, end_line: s.end.line, exported: s.exported })),
      imports: r.imports.filter((i) => i.specifier !== null).map((i) => ({ specifier: i.specifier, line: i.start.line, kind: i.kind })),
    };
  },
});

// ------------------------------------------------------------- resolution

const packageName = (s) => { const p = s.split("/"); return s.startsWith("@") ? (p.length > 1 ? p.slice(0, 2).join("/") : null) : p[0]; };

function declaredPackages(snapshot, has) {
  const cache = new Map();
  const read = (dir) => {
    const f = dir ? `${dir}/package.json` : "package.json";
    if (!has(f)) return null;
    try {
      const j = JSON.parse(snapshot.read(f));
      return new Set([j.name, ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) => Object.keys(j[k] ?? {}))].filter(Boolean));
    } catch { return new Set(); }
  };
  // Node looks in every ancestor directory's node_modules, so every ancestor manifest counts.
  return (from) => {
    const dir = from.split("/").slice(0, -1).join("/");
    if (!cache.has(dir)) {
      const all = new Set();
      for (let d = dir; ; d = d.split("/").slice(0, -1).join("/")) { for (const n of read(d) ?? []) all.add(n); if (!d) break; }
      cache.set(dir, all);
    }
    return cache.get(dir);
  };
}

/** Where one import goes: { status: file | package | builtin | unresolved, … }. */
function resolver(snapshot, paths) {
  const has = (p) => paths.has(p);
  const excluded = new Map((snapshot.excluded?.() ?? []).map((x) => [x.path, x.rule]));
  const whole = snapshot.inCommit ?? (() => false);
  const declared = declaredPackages(snapshot, has);
  return (from, imp) => {
    const s = imp.specifier;
    if (s === null) return { status: "unresolved", reason: "computed" };
    if (s === "") return { status: "unresolved", reason: "empty" };
    if (/^(?:\.\.?(?:\/|$)|\/)/.test(s)) {
      const list = candidates(from, s === "." || s === ".." ? s + "/" : s);
      if (!list.length) return { status: "unresolved", reason: "outside-repository" };
      const hit = list.find(has);
      if (hit) return { status: "file", path: hit, ...(hit === list[0] ? {} : { probed: true }) };
      const ex = list.find((p) => excluded.has(p));
      if (ex) return { status: "unresolved", reason: "excluded", path: ex, rule: excluded.get(ex) };
      const out = list.find((p) => whole(p));
      if (out) return { status: "unresolved", reason: "out-of-scope", path: out };
      return { status: "unresolved", reason: "not-found" };
    }
    if (/^(?:node|cloudflare):./.test(s)) return { status: "builtin", name: s };
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return { status: "unresolved", reason: "url" };
    if (s.startsWith("#")) return { status: "unresolved", reason: "subpath-import" };
    const name = packageName(s);
    if (name && declared(from).has(name)) return { status: "package", name };
    if (BUILTIN.has(s)) return { status: "builtin", name: `node:${s}` };
    return { status: "unresolved", reason: "undeclared-package", ...(name ? { name } : {}) };
  };
}

// ---------------------------------------------------------- symbol aliases

/**
 * Where an exported name is really defined, following aliases, imported
 * bindings and re-exports (ECMAScript ResolveExport: explicit names before
 * star exports, `default` never through a star, two different star targets
 * are ambiguous). Every path ends: a repeated (file, name) is `cycle`.
 */
export function resolveExport(files, file, name, via = [], seen = new Set()) {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return { status: "cycle", via };
  seen.add(key);
  const f = files[file];
  if (!f) return { status: "missing", via };
  if (f.language !== "js") return name === "default" ? { status: "defined", path: file, symbol: "default", via } : { status: "missing", via };
  const step = [...via, { path: file, name }];
  const follow = (imp, imported) => {
    const t = imp.target;
    if (t.status === "package" || t.status === "builtin") return { status: "external", module: imp.specifier, name: imported, via: step };
    if (t.status !== "file") return { status: "unresolved-module", specifier: imp.specifier, reason: t.reason, via: step };
    if (imported === "*") return { status: "namespace", path: t.path, via: step };
    return resolveExport(files, t.path, imported, step, seen);
  };
  const own = f.exports.find((x) => x.name === name && x.name !== "*");
  if (own) {
    if (own.from !== undefined) return follow(f.imports[own.from], own.imported);
    if (own.local != null) {
      for (const imp of f.imports) for (const b of imp.bindings) if (b.local === own.local) return follow(imp, b.imported);
    }
    return { status: "defined", path: file, symbol: own.local ?? (own.cjs && name === "default" ? "module.exports" : name), via };
  }
  // CommonJS: the default import of a module without a default is module.exports.
  if (name === "default" && (f.module === "cjs" || file.endsWith(".cjs"))) return { status: "defined", path: file, symbol: "module.exports", via };
  if (name === "default") return { status: "missing", via };
  let found = null, blocked = null;
  for (const x of f.exports.filter((e) => e.name === "*")) {
    const r = follow(f.imports[x.from], name);
    if (r.status === "missing" || r.status === "cycle") continue;
    if (r.status === "external" || r.status === "unresolved-module") { blocked ??= r; continue; } // cannot tell what it exports
    if (found && (found.path !== r.path || found.symbol !== r.symbol || found.status !== r.status)) return { status: "ambiguous", via: step };
    found ??= r;
  }
  return found ?? (blocked ? { ...blocked, status: "maybe-external" } : { status: "missing", via });
}

// ----------------------------------------------------------------- cycles

/** Strongly connected components with a cycle, each sorted, in path order (iterative Tarjan). */
export function cycles(nodes, edges) {
  const adj = new Map(nodes.map((n) => [n, []]));
  const self = new Set();
  for (const [a, b] of edges) { if (a === b) self.add(a); else adj.get(a)?.push(b); }
  const index = new Map(), low = new Map(), on = new Set(), stack = [], out = [];
  let n = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [[root, 0]];
    while (work.length) {
      const top = work[work.length - 1], [v] = top;
      if (top[1] === 0) { index.set(v, n); low.set(v, n); n++; stack.push(v); on.add(v); }
      let down = false;
      while (top[1] < adj.get(v).length) {
        const w = adj.get(v)[top[1]++];
        if (!index.has(w)) { work.push([w, 0]); down = true; break; }
        if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      }
      if (down) continue;
      if (low.get(v) === index.get(v)) {
        const c = [];
        let w;
        do { w = stack.pop(); on.delete(w); c.push(w); } while (w !== v);
        if (c.length > 1 || self.has(v)) out.push(c.sort(cmp));
      }
      work.pop();
      if (work.length) { const u = work[work.length - 1][0]; low.set(u, Math.min(low.get(u), low.get(v))); }
    }
  }
  return out.sort((a, b) => cmp(a[0], b[0]));
}

// ------------------------------------------------------------------ build

/** Builds the intel.code-graph.v1 document of one snapshot. */
export function buildGraph(snapshot) {
  const all = new Set(snapshot.paths());
  const files = Object.create(null);  // a path may be "__proto__"
  for (const p of snapshot.paths()) {
    const r = parseFile(p, snapshot.read(p));
    if (r) files[p] = { blob: snapshot.blob(p), ...r, parser: `${r.parser.name}@${r.parser.version}` };
    else files[p] = { blob: snapshot.blob(p), language: /\.json$/.test(p) ? "json" : "other", symbols: [], imports: [], exports: [], errors: [] };
  }
  const resolve = resolver(snapshot, all);
  const edges = [], unresolved = [], external = new Map();
  for (const [p, f] of Object.entries(files)) for (const i of f.imports) {
    i.target = resolve(p, i);
    if (i.target.status === "file") edges.push({ from: p, to: i.target.path, kind: i.kind, line: i.start.line });
    else if (i.target.status === "unresolved") unresolved.push({ from: p, line: i.start.line, kind: i.kind, specifier: i.specifier, reason: i.target.reason, ...(i.target.path ? { path: i.target.path } : {}), ...(i.target.rule ? { rule: i.target.rule } : {}) });
    else { const k = `${i.target.status}:${i.target.name}`; if (!external.has(k)) external.set(k, new Set()); external.get(k).add(p); }
  }
  // Each imported name, traced to its definition.
  const bindings = [];
  for (const [p, f] of Object.entries(files)) for (const i of f.imports) for (const b of i.bindings) {
    if (i.target.status !== "file") continue;
    const r = b.imported === "*" ? { status: "namespace", path: i.target.path, via: [] } : resolveExport(files, i.target.path, b.imported);
    const { via, ...origin } = r;
    bindings.push({ in: p, line: i.start.line, local: b.local, imported: b.imported, from: i.target.path, origin: { ...origin, hops: via.length } });
  }
  const pairs = (keep) => edges.filter((e) => keep.includes(e.kind)).map((e) => [e.from, e.to]);
  const nodes = Object.keys(files);
  const load = ["static", "reexport", "require", "include", "layout"];
  const manifest = snapshot.manifest?.();
  const body = {
    schema: SCHEMA, status: "provisional", admission: "candidate",
    commit: snapshot.commit,
    index: manifest ? { index_sha256: manifest.index_sha256, policy_sha256: manifest.policy.sha256 } : null,
    parsers: [PARSER, LIQUID_PARSER].map((p) => ({ ...p })),
    files, edges, unresolved, bindings,
    external: [...external].map(([k, v]) => ({ kind: k.slice(0, k.indexOf(":")), name: k.slice(k.indexOf(":") + 1), used_by: [...v].sort(cmp) })).sort((a, b) => cmp(a.kind + a.name, b.kind + b.name)),
    cycles: { load_time: cycles(nodes, pairs(load)), any: cycles(nodes, pairs([...load, "dynamic"])) },
  };
  return { ...body, graph_sha256: sha256(canonical(body)) };
}

/** Structural check of a graph document. Returns problem codes. */
export function validateGraph(g) {
  if (!g || g.schema !== SCHEMA) return ["schema"];
  const errs = [], known = (p) => Object.prototype.hasOwnProperty.call(g.files, p);
  if (!Array.isArray(g.parsers) || g.parsers.some((p) => !p.name || !p.version)) errs.push("parsers");
  for (const e of g.edges) if (!known(e.from) || !known(e.to)) errs.push(`dangling:${e.from}`);
  for (const [p, f] of Object.entries(g.files)) for (const s of f.symbols) if (s.start.line > s.end.line || (s.start.line === s.end.line && s.start.col > s.end.col)) errs.push(`span:${p}:${s.name}`);
  const { graph_sha256, ...body } = g;
  if (sha256(canonical(body)) !== graph_sha256) errs.push("graph_sha256");
  return errs;
}

export function main(argv = process.argv.slice(2), { log = console.log, err = console.error } = {}) {
  const opt = { repo: ".", rev: null, include: "", out: null };
  for (let i = 0; i < argv.length; i++) {
    if (["--repo", "--rev", "--include", "--out"].includes(argv[i]) && argv[i + 1] !== undefined) opt[argv[i].slice(2)] = argv[++i];
    else { err("usage: graph.mjs --rev <commit-ish> [--repo DIR] [--include a/,b/] [--out FILE]"); return 2; }
  }
  if (!opt.rev) { err("--rev is required: name the commit"); return 2; }
  try {
    const g = buildGraph(pinnedSnapshot(opt.repo, opt.rev, { include: opt.include ? opt.include.split(",") : [""] }));
    if (opt.out) {
      if (!outsideRepo(opt.repo, opt.out)) { err("refused: --out must be outside the repository"); return 1; }
      fs.writeFileSync(opt.out, JSON.stringify(g) + "\n");
    }
    const n = (k) => Object.values(g.files).reduce((a, f) => a + f[k].length, 0);
    const why = {};
    for (const u of g.unresolved) why[u.reason] = (why[u.reason] || 0) + 1;
    log(`graph of ${g.commit}: ${Object.keys(g.files).length} files, ${n("symbols")} symbols, ${g.edges.length} edges, ${g.unresolved.length} unresolved ${JSON.stringify(why)}, ${g.cycles.load_time.length} load-time cycles, graph ${g.graph_sha256}`);
    return 0;
  } catch (e) { err(`refused: ${String(e.message).split("\n")[0]}`); return 1; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
