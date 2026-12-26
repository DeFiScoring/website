#!/usr/bin/env node
// Routes, auth boundaries, API schemas and migrations of one pinned commit,
// and what changed between two commits (INT-033, #1101).
//
// Everything is read as text through an INT-031 snapshot. Worker code is
// parsed (INT-032), never imported. Migrations run only in the in-memory
// replay of sql.mjs. Output: intel.api-surface.v1, intel.api-surface-diff.v1.
//
//   node tools/intel/code/api-surface.mjs --rev <commit-ish> [--repo DIR] [--out FILE]
//   node tools/intel/code/api-surface.mjs --base <commit-ish> --head <commit-ish> [--repo DIR] [--out FILE] [--json]
//
// Exit codes: 0 extracted / no breaking change, 1 refused, 2 usage, 3 breaking change found.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenize, positions } from "./js-parse.mjs";
import { buildGraph } from "./graph.mjs";
import { canonical, sha256 } from "./index.mjs";
import { pinnedSnapshot, outsideRepo } from "./repo-index.mjs";
import { factsOf, replay } from "./sql.mjs";

export const SCHEMA = "intel.api-surface.v1";
export const DIFF_SCHEMA = "intel.api-surface-diff.v1";
export const EXTRACTOR = Object.freeze({ name: "intel-api-surface", version: "3" });
const POLICY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../contracts/api-surface-policy.v1.json");
export const DEFAULT_POLICY = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const own = (o, k) => (o != null && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

function checkPolicy(p) {
  if (p?.schema !== "intel.api-surface-policy.v1") throw new Error("bad_policy: schema");
  for (const l of [...Object.values(p.guards.calls), ...Object.values(p.guards.env)]) if (!Number.isInteger(own(p.guards.levels, l))) throw new Error(`bad_policy: unknown level ${l}`);
  if (!Number.isInteger(p.guards.depth) || p.guards.depth < 0 || p.guards.depth > 6) throw new Error("bad_policy: depth");
  return { id: p.id, version: p.version, sha256: sha256(canonical(p)) };
}

// ------------------------------------------------------ source, by file

/** Tokens and helpers for one JavaScript file. */
function reader(text) {
  const T = tokenize(text).tokens, at = positions(text);
  const is = (i, v) => T[i] !== undefined && (T[i].t === "id" || T[i].t === "punct") && T[i].v === v;
  const skip = (i) => (T[i]?.match > i ? T[i].match : i);
  const textOf = (a, b) => (a > b ? "" : text.slice(T[a].s, T[b].e).replace(/\s+/g, " "));
  // Module constants with a literal string value: const X = "…".
  const consts = new Map();
  for (let i = 0, d = 0; i < T.length; i++) {
    if (T[i].t === "punct" && "([{".includes(T[i].v)) d++;
    if (T[i].t === "punct" && ")]}".includes(T[i].v)) d--;
    if (d === 0 && is(i, "const") && T[i + 1]?.t === "id" && is(i + 2, "=") && T[i + 3]?.t === "str" && (is(i + 4, ";") || T[i + 4]?.nl)) consts.set(T[i + 1].v, T[i + 3].v);
  }
  // Value of tokens a..b when it is a literal, a constant, or a + of those.
  const string = (a, b) => {
    let out = "";
    for (let i = a; i <= b; i += 2) {
      const v = T[i]?.t === "str" || (T[i]?.t === "tmpl" && T[i].simple) ? T[i].v : T[i]?.t === "id" ? consts.get(T[i].v) : undefined;
      if (v === undefined || (i + 1 <= b && !is(i + 1, "+")) || i + 1 === b) return null;
      out += v;
    }
    return a <= b ? out : null;
  };
  const endOfStatement = (i, stop) => { let j = i; while (j <= stop && !is(j, ";")) { if (j > i && T[j].nl && !(T[j].t === "punct") && !["=>", ",", "(", "+", "&&", "||", "?", ":", "="].includes(T[j - 1].v)) return j - 1; j = skip(j) + 1; } return Math.min(j, stop); };
  return { T, at, is, skip, textOf, string, endOfStatement };
}

// ------------------------------------------------------ route conditions

const ANY = { methods: null, exact: null, prefix: null, suffix: null, template: null, when: [] };

/** Both conditions at once, or null when they cannot hold together. */
function both(a, b) {
  const methods = a.methods && b.methods ? a.methods.filter((m) => b.methods.includes(m)) : a.methods ?? b.methods;
  if (methods && !methods.length) return null;
  const exact = a.exact ?? b.exact, prefix = [a.prefix, b.prefix].filter((x) => x !== null).sort((x, y) => y.length - x.length)[0] ?? null, suffix = a.suffix ?? b.suffix;
  if (a.exact !== null && b.exact !== null && a.exact !== b.exact) return null;
  if (a.prefix !== null && b.prefix !== null && !a.prefix.startsWith(b.prefix) && !b.prefix.startsWith(a.prefix)) return null;
  if (exact !== null && ((prefix !== null && !exact.startsWith(prefix)) || (suffix !== null && !exact.endsWith(suffix)))) return null;
  return { methods, exact, prefix: exact === null ? prefix : null, suffix: exact === null ? suffix : null, template: a.template ?? b.template, when: [...new Set([...a.when, ...b.when])] };
}
const hasPath = (c) => c.exact !== null || c.prefix !== null || c.suffix !== null || c.template !== null;

/** /^\/v2\/x\/([^/]+)$/ → /v2/x/{1}. Null for anything less simple. */
export function templateOf(regex) {
  const m = /^\/\^([\s\S]*)\$\/[a-z]*$/.exec(regex);
  if (!m) return null;
  let out = "", n = 0;
  for (let i = 0; i < m[1].length; i++) {
    const c = m[1][i];
    if (c === "\\") { const d = m[1][++i]; if (/[a-zA-Z0-9]/.test(d ?? "a")) return null; out += d; continue; }
    if (c === "(") { const e = m[1].indexOf(")", i); if (e < 0 || m[1].slice(i + 1, e).includes("(")) return null; out += `{${++n}}`; i = e; if (/[*+?{]/.test(m[1][i + 1] ?? "")) return null; continue; }
    if (/[.*+?[\]{}|)]/.test(c)) return null;
    out += c;
  }
  return out;
}

/** Reads one dispatcher file: routes, and path conditions it could not read. */
function dispatcherRoutes(file, text) {
  const { T, at, is, skip, textOf, string, endOfStatement } = reader(text);
  const routes = [], unread = [];
  // const p = url.pathname and const { pathname: p } = … give the path another name.
  const alias = new Set(["pathname"]), named = new Set(), read_ = new Set();
  for (let i = 0; i < T.length; i++) if (T[i].t === "id" && T[i].v === "pathname") {
    if (is(i + 1, ":") && T[i + 2]?.t === "id" && (is(i + 3, "}") || is(i + 3, ","))) { alias.add(T[i + 2].v); named.add(i).add(i + 2); continue; }
    let k = i;
    while (is(k - 1, ".") && (T[k - 2]?.t === "id" || is(k - 2, ")"))) k = (is(k - 2, ")") ? T[k - 2].match : k - 2);
    if (is(k - 1, "new")) k--;
    if (T[k - 1]?.t === "id" && T[k - 1].v !== "return" && is(k - 2, "new")) k -= 2;
    if (is(k - 1, "=") && T[k - 2]?.t === "id" && ["const", "let", "var"].includes(T[k - 3]?.v) && (is(i + 1, ";") || T[i + 1]?.nl)) { alias.add(T[k - 2].v); named.add(i).add(k - 2); }
  }
  const isPath = (a, b) => T[b]?.t === "id" && ((alias.has(T[b].v) && a === b) || (T[b].v === "pathname" && is(b - 1, ".")));
  const isMethod = (a, b) => b - a === 2 && T[b].v === "method" && is(b - 1, ".");
  const split = (a, b, op) => { const out = []; let s = a; for (let i = a; i <= b; i = skip(i) + 1) if (is(i, op)) { out.push([s, i - 1]); s = i + 1; } out.push([s, b]); return out; };
  const other = (a, b) => {
    const t = textOf(a, b);
    if (T.slice(a, b + 1).some((x, k) => x.t === "id" && alias.has(x.v) && (x.v === "pathname" || !is(a + k - 1, ".")))) unread.push({ file, line: at(T[a].s).line, condition: t.slice(0, 160) });
    return [{ ...ANY, when: [t] }];
  };
  const atom = (a, b) => {
    // x === y, either way round
    for (let i = a; i <= b; i = skip(i) + 1) if (is(i, "===") || is(i, "==")) {
      for (const [l, r, p, q] of [[a, i - 1, i + 1, b], [i + 1, b, a, i - 1]]) {
        const v = string(p, q);
        if (v === null) continue;
        if (isPath(l, r)) return [{ ...ANY, exact: v }];
        if (isMethod(l, r)) return [{ ...ANY, methods: [v] }];
      }
      return other(a, b);
    }
    // path.startsWith("…"), path.endsWith("…")
    if (is(b, ")") && T[b].match !== undefined) {
      const open = T[b].match, fn = T[open - 1]?.v;
      if ((fn === "startsWith" || fn === "endsWith") && is(open - 2, ".") && isPath(a, open - 3)) {
        const v = string(open + 1, b - 1);
        if (v !== null) return [{ ...ANY, [fn === "startsWith" ? "prefix" : "suffix"]: v }];
      }
      // ["GET", "HEAD"].includes(request.method)
      if (fn === "includes" && is(a, "[") && skip(a) === open - 3 && isMethod(open + 1, b - 1)) {
        const list = split(a + 1, open - 4, ",").map(([x, y]) => string(x, y));
        if (list.every((x) => x !== null)) return [{ ...ANY, methods: list }];
      }
      // /re/.exec(path), /re/.test(path), path.match(/re/), also as (m = …)
      const from = T[a]?.t === "id" && is(a + 1, "=") ? a + 2 : a;
      const re = T[from]?.t === "regex" && (fn === "exec" || fn === "test") && from === open - 3 && isPath(open + 1, b - 1) ? T[from].v
        : fn === "match" && isPath(from, open - 3) && T[open + 1]?.t === "regex" && open + 2 === b ? T[open + 1].v : null;
      const template = re && templateOf(re);
      if (template) return [{ ...ANY, template }];
    }
    return other(a, b);
  };
  // A condition as a list of alternatives.
  const read = (a, b) => {
    for (let i = a; i <= b; i++) read_.add(i);
    while (is(a, "(") && skip(a) === b) { a++; b--; }
    const or = split(a, b, "||");
    if (or.length > 1) return or.flatMap(([x, y]) => read(x, y));
    const and = split(a, b, "&&");
    if (and.length > 1) return and.map(([x, y]) => read(x, y)).reduce((l, r) => l.flatMap((x) => r.map((y) => both(x, y)).filter(Boolean)).slice(0, 64), [ANY]);
    return atom(a, b);
  };
  // if (method !== "A" && method !== "B") return … leaves only A and B below it.
  const onlyMethods = (a, b) => {
    const list = split(a, b, "&&").map(([x, y]) => { for (let i = x; i <= y; i++) if (is(i, "!==") && isMethod(x, i - 1)) return string(i + 1, y); return null; });
    return list.length && list.every((x) => x !== null) ? list : null;
  };
  const emit = (ctx, bodyStart, a, b) => {
    for (const c of ctx) {
      if (!hasPath(c)) continue;
      const p = c.exact ?? c.template ?? `${c.prefix ?? ""}*${c.suffix ?? ""}`;
      for (const method of c.methods ?? ["ANY"]) routes.push({ method, path: p, when: c.when, file, line: at(T[a].s).line, range: [bodyStart, b] });
    }
  };
  const walk = (a, b, ctx, bodyStart) => {
    for (let i = a; i <= b; i++) {
      if (is(i, "if") && !is(i - 1, ".") && is(i + 1, "(")) {
        const open = i + 1, close = skip(open);
        if (close === open) return;
        const body = close + 1, end = is(body, "{") ? skip(body) : endOfStatement(body, b);
        const alts = read(open + 1, close - 1);
        const relevant = alts.some((c) => hasPath(c) || c.methods);
        const inner = relevant ? ctx.flatMap((x) => alts.map((y) => both(x, y)).filter(Boolean)) : ctx;
        if (inner.length) walk(is(body, "{") ? body + 1 : body, is(body, "{") ? end - 1 : end, relevant ? inner : ctx.map((c) => ({ ...c, skip: true })), relevant ? body : bodyStart);
        const only = onlyMethods(open + 1, close - 1);
        if (only) ctx = ctx.map((c) => both(c, { ...ANY, methods: only })).filter(Boolean);
        i = end;
        continue;
      }
      // What a block narrows ends with the block (another function's method check, say).
      if (is(i, "{") && skip(i) > i) { walk(i + 1, Math.min(b, skip(i) - 1), ctx, bodyStart); i = skip(i); continue; }
      if (is(i, "return") && !is(i - 1, ".")) {
        const end = endOfStatement(i, b), empty = end <= i + 1 && (is(i + 1, ";") || end === i), nul = is(i + 1, "null") && end <= i + 2;
        if (!empty && !nul) emit(ctx.filter((c) => !c.skip), bodyStart, i, end);
        i = end;
      }
    }
  };
  walk(0, T.length - 1, [ANY], 0);
  // A path used anywhere else (switch, ?:, a table lookup) may choose a route too.
  for (let i = 0; i < T.length; i++) {
    if (T[i].t !== "id" || !alias.has(T[i].v) || read_.has(i) || named.has(i) || (T[i].v !== "pathname" && (is(i - 1, ".") || is(i - 1, "?.") || is(i + 1, ":")))) continue;
    if (is(i + 1, ".") && is(i + 2, "slice")) continue;             // a sliced path is a documented limitation
    let s = i, e = i;
    while (s > 0 && i - s < 12 && !["{", "}", ";"].includes(T[s - 1].v)) s--;
    while (e < T.length - 1 && e - i < 12 && !["{", "}", ";"].includes(T[e + 1].v)) e++;
    unread.push({ file, line: at(T[i].s).line, condition: textOf(s, e).slice(0, 160) });
  }
  return { routes, unread };
}

/** Literal route registries: const X_ROUTES = [ { method: "…", path: "…", handler: "…" } ]. */
function registryRoutes(file, text, nameRe) {
  const { T, at, is, skip, string } = reader(text);
  const routes = [];
  for (let i = 0; i < T.length; i++) {
    if (!is(i, "const") || T[i + 1]?.t !== "id" || !nameRe.test(T[i + 1].v) || !is(i + 2, "=")) continue;
    let j = i + 3;
    while (T[j]?.t === "id" || is(j, ".") || is(j, "(")) j++;                    // Object.freeze(
    if (!is(j, "[")) continue;
    for (let k = j + 1; k < skip(j); k = skip(k) + 1) {
      if (!is(k, "{")) continue;
      const rec = {};
      for (let m = k + 1; m < skip(k); m = skip(m) + 1) if ((T[m].t === "id" || T[m].t === "str") && is(m + 1, ":")) { const v = string(m + 2, m + 2); if (v !== null) rec[T[m].v] = v; m += 2; }
      if (typeof rec.method === "string" && typeof rec.path === "string") routes.push({ method: rec.method, path: rec.path, handler: rec.handler ?? null, registry: T[i + 1].v, when: [], file, line: at(T[k].s).line });
    }
  }
  return routes;
}

// ------------------------------------------------------------- guards

/** Finds guard calls reachable from a token range, following calls into the graph. */
function guardTracer(snapshot, graph, policy) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file);
    const text = snapshot.read(file), f = graph.files[file];
    const r = text === undefined || f?.language !== "js" ? null : { ...reader(text), spans: new Map() };
    if (r) {
      const byPos = new Map(r.T.map((t, i) => [`${r.at(t.s).line}:${r.at(t.s).col}`, i]));
      for (const s of f.symbols) {
        const a = byPos.get(`${s.start.line}:${s.start.col}`);
        if (a === undefined) continue;
        let b = a;
        while (b + 1 < r.T.length) { const p = r.at(r.T[b + 1].s); if (p.line > s.end.line || (p.line === s.end.line && p.col > s.end.col)) break; b++; }
        r.spans.set(s.name, [a, b]);
      }
    }
    cache.set(file, r);
    return r;
  };
  const bindings = new Map();
  for (const b of graph.bindings) bindings.set(`${b.in}\0${b.local}`, b.origin);
  const target = (file, name) => {
    const o = bindings.get(`${file}\0${name}`);
    if (o) return o.status === "defined" ? { file: o.path, name: o.symbol } : null;
    return load(file)?.spans.has(name) ? { file, name } : null;
  };
  // const x = await guard(…); if (… x …) return → the result decides.
  const checked = (R, call, end) => {
    const { T, is, skip } = R;
    let i = call - 1;
    if (is(i, "await")) i--;
    if (is(i, "return") || is(i, "=>")) return true;
    // The guard's own result inside a condition.
    let depth = 0;
    for (let k = call - 1; k >= 0 && k > call - 40; k--) {
      if (is(k, ")")) { k = T[k].match ?? k; continue; }
      if (is(k, "(")) { depth++; if (is(k - 1, "if")) { const body = skip(k) + 1; return is(body, "return") || is(body, "throw") || is(body, "{"); } }
      if (is(k, ";") || is(k, "{") || is(k, "}")) break;
    }
    // const x = a ? await guard(…) : await guard(…);
    while (i >= 0 && !is(i, "=") && !is(i, ";") && !is(i, "{") && !(is(i, "}") && T[i].block)) i = (is(i, ")") || is(i, "]") || is(i, "}") ? T[i].match ?? i : i) - 1;
    if (!is(i, "=")) return false;
    const names = new Set();
    for (let k = i - 1; k >= 0 && !is(k, ";") && !["const", "let", "var"].includes(T[k].v) && k > i - 20; k--) if (T[k].t === "id") names.add(T[k].v);
    for (let k = call; k <= end; k++) {
      if (!is(k, "if") || !is(k + 1, "(")) continue;
      const close = skip(k + 1);
      let uses = false;
      for (let m = k + 2; m < close; m++) if (T[m].t === "id" && names.has(T[m].v) && !is(m - 1, ".")) uses = true;
      if (!uses) continue;
      const body = close + 1;
      const stop = is(body, "{") ? skip(body) : body + 1;
      for (let m = body; m <= stop; m++) if (is(m, "return") || is(m, "throw")) return true;
    }
    // Handed on: return use(x) is left to the reader.
    return false;
  };
  // For the "{" at k: undefined unless it opens a function written inside another block of a..; then
  // where that function is called, or null when it is only defined.
  const localFunction = (R, a, k) => {
    const { T, is, skip } = R;
    let p;
    if (is(k - 1, "=>")) p = is(k - 2, ")") ? T[k - 2].match : k - 2;
    else if (is(k - 1, ")") && !["if", "for", "while", "switch", "catch", "with", "await"].includes(T[T[k - 1].match - 1]?.v)) p = T[k - 1].match - 1;
    else return undefined;
    let open = null;                                                // the bracket around the function
    for (let j = k - 1; j >= a; j--) { if (T[j].match !== undefined && T[j].match < j) j = T[j].match; else if (["{", "(", "["].includes(T[j].v) && T[j].match > k) { open = j; break; } }
    if (open === null) return undefined;                            // the traced function itself
    if (is(open, "(")) return undefined;                            // handed to a call, or called on the spot
    let name = null;
    for (let j = p; j >= Math.max(a, p - 4); j--) {
      if (is(j, "function")) { name = is(k - 1, "=>") ? null : T[j + 1]?.t === "id" ? T[j + 1].v : is(j - 1, "=") ? T[j - 2]?.v : is(j - 1, "async") && is(j - 2, "=") ? T[j - 3]?.v : null; break; }
      if (is(j, "=") && T[j - 1]?.t === "id") { name = T[j - 1].v; break; }
    }
    if (name) for (let j = skip(k) + 1; j < T.length && j <= (T[open].match ?? T.length); j++) if (is(j, name) && is(j + 1, "(") && !is(j - 1, ".")) return j;
    return null;
  };
  // Is the call at i, inside a..b, reached only on some paths? An early return above it is not noticed.
  const conditional = (R, a, i) => {
    const { T, is, skip } = R, name = T[i].v;
    let inStatement = true;
    for (let k = i - 1; k >= a; k--) {
      if (is(k, "{")) {
        if (is(k - 1, "else") || is(k - 1, "catch") || (is(k - 1, ")") && T[k - 1].stmtParen && is(T[k - 1].match - 1, "if") && k - 1 >= a) || (is(k - 1, ")") && is(T[k - 1].match - 1, "switch"))) return true;
        const call = localFunction(R, a, k);
        if (call !== undefined) return call === null || conditional(R, a, call);
        inStatement = true;
        continue;
      }
      if (!inStatement) { if ((is(k, ")") || is(k, "]") || is(k, "}")) && T[k].match !== undefined) k = T[k].match; continue; }
      if (is(k, ")") && T[k].stmtParen && is(T[k].match - 1, "if")) return true;       // if (…) guard();
      if (is(k, "else")) return true;
      if (is(k, "&&") || is(k, "||") || is(k, "??")) return true;
      if (is(k, "?") || is(k, ":")) {
        // Both arms of one ternary calling the same guard: always called.
        let from = k, to = i, n = 0;
        while (from > a && !is(from, ";") && !is(from, "{") && !(is(from, "}") && T[from].block)) from = (T[from].match < from ? T[from].match : from) - 1;
        while (to < T.length && !is(to, ";")) to = skip(to) + 1;
        const marks = [];
        for (let m = from + 1; m < to; m = skip(m) + 1) { if (["?", ":", "&&", "||", "??"].includes(T[m].v) && T[m].t === "punct") marks.push(T[m].v); if (is(m, name) && is(m + 1, "(")) { n++; marks.push("guard"); } }
        if (n !== 2 || marks.join(" ") !== "? guard : guard") return true;
        k = from + 1;
        continue;
      }
      if (is(k, ";") || (is(k, "}") && T[k].block)) { inStatement = false; if (is(k, "}")) k = T[k].match ?? k; continue; }
      if ((is(k, ")") || is(k, "]") || is(k, "}")) && T[k].match !== undefined) k = T[k].match;
    }
    return false;
  };
  // For a token compared inside an if: only an enclosing branch counts, not the comparison's own || and &&.
  const inBranch = (R, a, i) => { let k = i; while (k > a && !(R.is(k, "(") && R.T[k].match > i && R.is(k - 1, "if"))) k--; return k > a ? conditional(R, a, k - 1) : conditional(R, a, i); };
  const found = [];
  const visit = (file, a, b, depth, seen, via, maybe) => {
    const R = load(file);
    if (!R) return;
    const { T, at, is } = R;
    for (let i = a; i <= b; i++) {
      if (T[i].t !== "id") continue;
      const v = T[i].v, line = at(T[i].s).line;
      if (is(i - 1, ".") && T[i - 2]?.v === "env" && own(policy.guards.env, v)) {
        let cond = false;
        for (let k = i; k >= a && k > i - 60; k--) if (is(k, "(") && T[k].match > i && is(k - 1, "if")) cond = true;
        found.push({ guard: `env.${v}`, level: policy.guards.env[v], checked: cond, conditional: maybe || inBranch(R, a, i), file, line, via });
        continue;
      }
      if (is(i - 1, ".") || is(i - 1, "?.")) continue;
      const level = own(policy.guards.calls, v), call = is(i + 1, "(");
      if (level && !is(i - 1, "function") && !is(i - 1, "import")) {
        if (call) found.push({ guard: v, level, checked: checked(R, i, b), conditional: maybe || conditional(R, a, i), file, line, via });
        else if (is(i - 1, ":") || ((is(i + 1, ",") || is(i + 1, ")") || is(i + 1, "}")) && !is(i + 1, "="))) found.push({ guard: v, level, checked: null, conditional: maybe, file, line, via }); // passed on as a value
        continue;
      }
      if (!call || depth <= 0) continue;
      const t = target(file, v);
      if (!t) continue;
      const some = maybe || conditional(R, a, i), key = `${t.file}\0${t.name}`;
      if (seen.has(key) || (some && seen.has(`${key}\0some`))) continue;
      seen.add(some ? `${key}\0some` : key);
      const span = load(t.file)?.spans.get(t.name);
      if (span) visit(t.file, span[0], span[1], depth - 1, seen, [...via, t.name], some);
    }
  };
  return {
    range(file, a, b) { found.length = 0; visit(file, a, b, policy.guards.depth, new Set(), [], false); return summarize(found, policy); },
    symbol(file, name) { const t = target(file, name) ?? { file, name }; const s = load(t.file)?.spans.get(t.name); return s ? this.range(t.file, s[0], s[1]) : null; },
    firstCall(file, a, b) {
      const { T, is } = load(file), names = [];
      for (let i = a; i <= b; i++) if (T[i].t === "id" && is(i + 1, "(") && !is(i - 1, ".") && target(file, T[i].v)) names.push(T[i].v);
      return names.find((n) => /^handle/.test(n)) ?? names[0] ?? null;
    },
  };
}

function summarize(found, policy) {
  const by = new Map();
  for (const f of found) {
    const k = f.guard, prev = by.get(k);
    const better = !prev || (prev.conditional && !f.conditional) || (prev.conditional === f.conditional && prev.checked !== true && f.checked === true);
    if (better) by.set(k, { guard: f.guard, level: f.level, checked: f.checked, conditional: f.conditional, file: f.file, line: f.line, via: [...f.via] });
  }
  const guards = [...by.values()].sort((a, b) => policy.guards.levels[b.level] - policy.guards.levels[a.level] || cmp(a.guard, b.guard));
  // A guard on some paths only does not protect the route.
  return { level: guards.find((g) => !g.conditional)?.level ?? (guards.length ? "conditional" : "none-found"), guards };
}

// ----------------------------------------------------------- migrations

const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

function migrationSet(snapshot, dir) {
  const files = snapshot.paths().filter((p) => p.startsWith(dir) && p.endsWith(".sql") && !p.slice(dir.length).includes("/"));
  if (!files.length) return null;
  const problems = [], slots = new Map(), list = [];
  // Without an excluded file the replay below would describe another database.
  for (const x of snapshot.excluded?.() ?? []) if (x.path.startsWith(dir) && x.path.endsWith(".sql")) problems.push({ code: "migration-not-indexed", file: x.path.slice(dir.length), rule: x.rule });
  for (const p of files.sort(cmp)) {
    const name = p.slice(dir.length), m = NAME.exec(name), sql = snapshot.read(p);
    if (!m) problems.push({ code: "bad-name", file: name });
    const slot = m ? Number(m[1]) : null;
    if (slot !== null) { if (slots.has(slot)) problems.push({ code: "duplicate-slot", file: name, slot, with: slots.get(slot) }); else slots.set(slot, name); }
    list.push({ name, slot, sha256: sha256(sql), statements: factsOf(sql).filter((s) => !["create-table", "create-index", "create-trigger", "create-view", "insert", "select"].includes(s.kind) || s.refused) });
  }
  const seq = [...slots.keys()].sort((a, b) => a - b);
  for (let i = 0; i < seq.length; i++) if (seq[i] !== i + 1) { problems.push({ code: "slot-gap", expected: i + 1, slot: seq[i] }); break; }
  // Wrangler applies in file-name order.
  const run = replay(files.map((p) => ({ path: p.slice(dir.length), sql: snapshot.read(p) })));
  return { dir, files: list, problems, replay: run.ok ? { ok: true } : run, schema: run.ok ? run.schema : null };
}

// -------------------------------------------------------------- surface

/** Builds the intel.api-surface.v1 document of one snapshot. */
export function extractSurface(snapshot, { policy = DEFAULT_POLICY, graph = buildGraph(snapshot) } = {}) {
  const policyRef = checkPolicy(policy);
  const trace = guardTracer(snapshot, graph, policy);
  const nameRe = new RegExp(policy.routes.registry_name);
  const raw = [], unread = [], notRead = [];
  for (const p of snapshot.paths()) {
    if (!p.startsWith(policy.routes.under) || graph.files[p]?.language !== "js") continue;
    const text = snapshot.read(p);
    for (const r of registryRoutes(p, text, nameRe)) {
      const auth = r.handler ? trace.symbol(p, r.handler) : null;
      // No handler named: the guards of the module's exported handle… functions apply to all its routes.
      const shared = auth ?? graph.files[p].symbols.filter((s) => s.exported && /^handle/.test(s.name)).map((s) => trace.symbol(p, s.name)).find((x) => x?.guards.length) ?? null;
      raw.push({ ...r, auth: shared ?? { level: "none-found", guards: [] } });
    }
    if (policy.routes.dispatchers.includes(p)) {
      const d = dispatcherRoutes(p, text);
      for (const { range, ...r } of d.routes) raw.push({ ...r, registry: null, handler: trace.firstCall(p, range[0], range[1]), auth: trace.range(p, range[0], range[1]) });
      unread.push(...d.unread);
    } else if (/\bpathname\s*(?:===|!==|\.startsWith|\.match)/.test(text)) notRead.push(p);
  }
  const routes = new Map();
  for (const r of raw.sort((a, b) => cmp(a.path, b.path) || cmp(a.method, b.method) || cmp(a.file, b.file) || a.line - b.line)) {
    const key = `${r.method} ${r.path}${r.when.length ? ` when ${r.when.join(" && ")}` : ""}`;
    if (!routes.has(key)) routes.set(key, { key, ...r });
  }
  const schemas = {};
  for (const p of policy.openapi) {
    const text = snapshot.read(p);
    if (text === undefined) continue;
    try {
      const d = JSON.parse(text);
      if (!/^3\./.test(d.openapi ?? "")) throw new Error("not OpenAPI 3");
      schemas[p] = { ok: true, sha256: sha256(text), version: d.info?.version ?? null, document: { security: d.security ?? null, servers: d.servers ?? null, paths: d.paths ?? {}, components: d.components ?? {} } };
    } catch (e) { schemas[p] = { ok: false, sha256: sha256(text), error: String(e.message).slice(0, 120) }; }
  }
  const body = {
    schema: SCHEMA, status: "provisional", admission: "candidate",
    commit: snapshot.commit, graph_sha256: graph.graph_sha256, extractor: { ...EXTRACTOR }, policy: policyRef,
    routes: [...routes.values()], unread_conditions: unread, unread_files: notRead,
    excluded_sources: (snapshot.excluded?.() ?? []).filter((x) => (x.path.startsWith(policy.routes.under) && /\.(?:mjs|cjs|js)$/.test(x.path)) || policy.openapi.includes(x.path)),
    schemas, migrations: policy.migrations.map((d) => migrationSet(snapshot, d)).filter(Boolean),
  };
  return { ...body, surface_sha256: sha256(canonical(body)) };
}

export function validateSurface(s) {
  if (!s || s.schema !== SCHEMA) return ["schema"];
  const { surface_sha256, ...body } = s;
  return sha256(canonical(body)) === surface_sha256 ? [] : ["surface_sha256"];
}

// ----------------------------------------------------------- comparison

const SHAPE = (p) => p.replace(/\{[^}]*\}/g, "{}");

function compareRoutes(a, b, levels, add) {
  const A = new Map(a.routes.map((r) => [r.key, r])), B = new Map(b.routes.map((r) => [r.key, r]));
  const renamed = new Map();
  for (const [k, r] of A) if (!B.has(k)) {
    const twin = b.routes.find((x) => !A.has(x.key) && x.method === r.method && SHAPE(x.path) === SHAPE(r.path) && canonical(x.when) === canonical(r.when));
    if (twin) { renamed.set(k, twin); add("info", "route-parameter-renamed", k, { to: twin.key }); }
    else add("breaking", "route-removed", k, { was: `${r.file}:${r.line}` });
  }
  const taken = new Set([...renamed.values()].map((r) => r.key));
  for (const [k, r] of B) if (!A.has(k) && !taken.has(k)) add(r.auth.level === "none-found" ? "review" : "info", r.auth.level === "none-found" ? "route-added-without-guard" : "route-added", k, { at: `${r.file}:${r.line}`, auth: r.auth.level });
  for (const [k, r] of A) {
    const n = B.get(k) ?? renamed.get(k);
    if (!n) continue;
    const from = levels[r.auth.level], to = levels[n.auth.level];
    if (to < from) add("breaking", "auth-weakened", k, { from: r.auth.level, to: n.auth.level, security: true });
    else if (to > from) add("breaking", "auth-required", k, { from: r.auth.level, to: n.auth.level });
    else if (r.auth.level !== n.auth.level) add("review", "auth-changed", k, { from: r.auth.level, to: n.auth.level });
    for (const g of r.auth.guards) {
      const now = n.auth.guards.find((x) => x.guard === g.guard);
      if (now && g.checked === true && now.checked !== true) add("breaking", "auth-result-unchecked", k, { guard: g.guard, at: `${now.file}:${now.line}`, security: true });
      else if (now && !g.conditional && now.conditional && to >= from) add("review", "guard-now-conditional", k, { guard: g.guard });
      else if (!now && to >= from) add("review", "guard-removed", k, { guard: g.guard });
    }
    if (r.handler !== n.handler) add("info", "handler-changed", k, { from: r.handler, to: n.handler });
  }
}

const MIN = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"], MAX = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"];

const COMPARED = new Set([...MIN, ...MAX, "type", "nullable", "enum", "const", "pattern", "format", "properties", "required", "additionalProperties", "items", "oneOf", "anyOf", "allOf"]);
const NOTES = new Set(["title", "description", "example", "examples", "deprecated", "externalDocs", "xml", "$comment", "$defs"]);

/**
 * Follows a local "$ref" to its end, through chains. One that leaves the
 * document, points nowhere or loops gives { "x-unresolved": ref }, never an
 * empty object, which would compare as "nothing here".
 */
function deref(doc, s) {
  const first = s?.$ref;
  for (let n = 0; s && typeof s === "object" && typeof s.$ref === "string"; n++) {
    if (n >= 32 || !s.$ref.startsWith("#/")) return { "x-unresolved": first };
    s = s.$ref.slice(2).split("/").reduce((o, k) => own(o, k.replaceAll("~1", "/").replaceAll("~0", "~")), doc);
    if (s === undefined || s === null) return { "x-unresolved": first };
  }
  return s;
}
const single = (doc, s) => s.$ref.slice(2).split("/").reduce((o, k) => own(o, k.replaceAll("~1", "/").replaceAll("~0", "~")), doc);
const beside = ({ $ref, ...rest }) => rest;
/** One object for a schema and the chain it points to; what stands beside a "$ref" (3.1) is kept. */
const flat = (doc, s) => (s && typeof s === "object" && typeof s.$ref === "string" ? (unresolved(deref(doc, s)) ? deref(doc, s) : withBeside(flat(doc, single(doc, s)), beside(s))) : s);
const withBeside = (t, rest) => (Object.keys(rest).length ? (t && typeof t === "object" ? { ...t, ...rest } : t === true ? rest : t) : t);
/** A value and everything its references reach, so that a change behind the same "$ref" is seen. */
function reach(doc, v) {
  const refs = new Map(), stack = [v];
  while (stack.length) {
    const x = stack.pop();
    if (!x || typeof x !== "object") continue;
    if (typeof x.$ref === "string" && !refs.has(x.$ref)) { const t = deref(doc, { $ref: x.$ref }); refs.set(x.$ref, canonical(t ?? null)); stack.push(t); }
    stack.push(...Object.values(x));
  }
  return canonical([v ?? null, [...refs].sort((p, q) => cmp(p[0], q[0]))]);
}
const unresolved = (o) => (o && typeof o === "object" ? own(o, "x-unresolved") : undefined);

/** Is every value allowed by b also allowed by a? Reports where a client written for `a` breaks. */
function compareSchemas(A, B, a, b, dir, where, add, seen = new Set()) {
  const key = `${dir}\0${canonical(a ?? null)}\0${canonical(b ?? null)}`;
  if (seen.has(key)) return;
  seen.add(key);
  const lost = unresolved(deref(A, a)) ?? unresolved(deref(B, b));
  if (lost) { add("review", "reference-unresolved", where, { ref: lost }); return; }
  if (typeof a?.$ref === "string" && typeof b?.$ref === "string") {
    compareSchemas(A, B, beside(a), beside(b), dir, where, add, seen);
    compareSchemas(A, B, single(A, a), single(B, b), dir, where, add, seen);
    return;
  }
  a = flat(A, a); b = flat(B, b);
  if (a === true) a = {}; if (b === true) b = {};
  if (a === undefined || b === undefined || a === false || b === false) { if (canonical(a ?? null) !== canonical(b ?? null)) add("review", "schema-changed", where, {}); return; }
  if (canonical(a) === canonical(b) && !canonical(a).includes('"$ref"')) return;
  const req = dir === "request";
  // Requests may only widen; responses may only narrow.
  const sets = (code, x, y) => {
    if (!x && !y) return;
    const covers = (big, small) => !big || (small && small.every((v) => big.includes(v) || (v === "integer" && big.includes("number"))));
    if (!(req ? covers(y, x) : covers(x, y))) add("breaking", code, where, { from: x ?? "any", to: y ?? "any" });
    else if (canonical(x ?? null) !== canonical(y ?? null)) add("info", `${code}-compatible`, where, { from: x ?? "any", to: y ?? "any" });
  };
  const types = (s) => (s.type === undefined ? null : [s.type].flat().concat(s.nullable === true ? ["null"] : []).sort());
  const values = (s) => ("const" in s ? [canonical(s.const)] : s.enum ? s.enum.map(canonical).sort() : null);
  sets("type-changed", types(a), types(b));
  sets("enum-changed", values(a), values(b));
  for (const [list, tighter] of [[MIN, (x, y) => (y ?? -Infinity) > (x ?? -Infinity)], [MAX, (x, y) => (y ?? Infinity) < (x ?? Infinity)]]) for (const k of list) {
    const x = a[k], y = b[k];
    if (x !== y) add(req && tighter(x, y) ? "breaking" : "review", "bound-changed", where, { bound: k, from: x ?? null, to: y ?? null });
  }
  for (const k of ["pattern", "format", "x-external", "x-dangling"]) if (a[k] !== b[k]) add(k === "pattern" && req && b[k] !== undefined ? "breaking" : "review", `${k.replace("x-", "")}-changed`, where, { from: a[k] ?? null, to: b[k] ?? null });
  const pa = a.properties ?? {}, pb = b.properties ?? {}, ra = new Set(a.required ?? []), rb = new Set(b.required ?? []);
  for (const p of Object.keys(pa)) if (own(pb, p) === undefined) {
    if (req) add(b.additionalProperties === false ? "breaking" : "review", "request-property-removed", `${where}.${p}`, {});
    else add("breaking", "response-property-removed", `${where}.${p}`, {});
  } else compareSchemas(A, B, pa[p], pb[p], dir, `${where}.${p}`, add, seen);
  for (const p of Object.keys(pb)) if (own(pa, p) === undefined) {
    if (req && rb.has(p)) add("breaking", "request-property-required", `${where}.${p}`, { added: true });
    else add(!req && a.additionalProperties === false ? "review" : "info", "property-added", `${where}.${p}`, {});
  }
  for (const p of rb) if (!ra.has(p) && req && (own(pa, p) !== undefined || own(pb, p) === undefined)) add("breaking", "request-property-required", `${where}.${p}`, {});
  for (const p of ra) if (!rb.has(p) && !req && (own(pb, p) !== undefined || own(pa, p) === undefined)) add("breaking", "response-property-optional", `${where}.${p}`, {});
  const closed = (s) => s.additionalProperties === false;
  if (closed(a) !== closed(b)) add(req && closed(b) ? "breaking" : "review", "additional-properties-changed", where, { closed: closed(b) });
  else if (!closed(a)) compareSchemas(A, B, a.additionalProperties ?? {}, b.additionalProperties ?? {}, dir, `${where}.*`, add, seen);
  if (a.items || b.items) compareSchemas(A, B, a.items ?? {}, b.items ?? {}, dir, `${where}[]`, add, seen);
  for (const k of ["oneOf", "anyOf", "allOf"]) {
    const x = a[k] ?? [], y = b[k] ?? [];
    if (x.length === y.length) x.forEach((s, i) => compareSchemas(A, B, s, y[i], dir, `${where}<${k} ${i}>`, add, seen));
    else add("review", `${k}-changed`, where, { from: x.length, to: y.length });
  }
  // Any other keyword that differs is for a reader, also one this tool does not know.
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!COMPARED.has(k) && !NOTES.has(k) && !k.startsWith("x-") && reach(A, a[k]) !== reach(B, b[k])) add("review", "schema-changed", where, { keyword: k });
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

function compareOpenapi(file, A, B, add) {
  const say = (sev, code, where, detail) => add(sev, code, `${file} ${where}`, detail);
  // A part that cannot be resolved is named for review; the rest is still compared.
  const ref = (doc, o, where) => { const x = deref(doc, o ?? {}), u = unresolved(x); if (u) say("review", "reference-unresolved", where, { ref: u }); return u ? { "x-unresolved": u } : x; };
  const settled = (...xs) => xs.every((x) => !unresolved(x));
  const ops = (d) => { const m = new Map(); for (const [p, raw] of Object.entries(d.paths)) { const item = ref(d, raw, p); for (const k of METHODS) if (item[k]) m.set(`${k.toUpperCase()} ${SHAPE(p)}`, { path: p, op: item[k], shared: item.parameters ?? [], servers: item[k].servers ?? item.servers }); } return m; };
  const oa = ops(A), ob = ops(B);
  const servers = (xs, ys, where) => {
    const list = (s) => new Map((s?.length ? s : [{ url: "/" }]).map((v) => [canonical([v.url, v.variables ?? null]), v.url]));
    const p = list(xs), q = list(ys);
    for (const [k, url] of p) if (!q.has(k)) say("breaking", "server-removed", where, { url });
    for (const [k, url] of q) if (!p.has(k)) say("info", "server-added", where, { url });
  };
  servers(A.servers, B.servers, "servers");
  for (const [k, x] of oa) {
    const y = ob.get(k);
    if (!y) { say("breaking", "operation-removed", k, {}); continue; }
    if (x.servers || y.servers) servers(x.servers ?? A.servers, y.servers ?? B.servers, `${k} servers`);
    const media = (ca = {}, cb = {}, dir, at) => {
      for (const t of Object.keys(ca)) { if (!own(cb, t)) say("breaking", "media-type-removed", `${at} ${t}`, {}); else compareSchemas(A, B, ca[t].schema ?? {}, cb[t].schema ?? {}, dir, `${at} ${t} `, say); }
    };
    // Path parameters match by position, the others by place and name.
    const params = (d, e) => { const names = [...e.path.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]); return new Map([...e.shared, ...(e.op.parameters ?? [])].map((p) => ref(d, p, k)).filter((p) => settled(p)).map((p) => [p.in === "path" ? `path ${names.indexOf(p.name)}` : `${p.in} ${p.in === "header" ? String(p.name).toLowerCase() : p.name}`, p])); };
    const pa = params(A, x), pb = params(B, y);
    for (const [n, p] of pa) {
      const q = pb.get(n);
      if (!q) { say("review", "parameter-removed", `${k} ${n}`, {}); continue; }
      if (!p.required && q.required) say("breaking", "parameter-required", `${k} ${n}`, {});
      for (const s of ["style", "explode", "allowReserved", "allowEmptyValue"]) if (p[s] !== q[s]) say("review", "schema-changed", `${k} ${n}`, { keyword: s });
      compareSchemas(A, B, p.schema ?? {}, q.schema ?? {}, "request", `${k} ${n}`, say);
      if (p.content || q.content) media(p.content, q.content, "request", `${k} ${n}`);
    }
    for (const [n, q] of pb) if (!pa.has(n)) say(q.required ? "breaking" : "info", q.required ? "parameter-required" : "parameter-added", `${k} ${n}`, { added: true });
    const ba = ref(A, x.op.requestBody, `${k} request`), bb = ref(B, y.op.requestBody, `${k} request`);
    if (settled(ba, bb) && !ba.required && bb.required) say("breaking", "request-body-required", k, {});
    if (settled(ba, bb)) media(ba.content, bb.content, "request", `${k} request`);
    const headers = (ha = {}, hb = {}, at) => {
      const low = (h) => new Map(Object.entries(h).map(([n, v]) => [n.toLowerCase(), v])), p = low(ha), q = low(hb);
      for (const [n, v] of p) {
        if (!q.has(n)) { say("breaking", "response-header-removed", `${at} ${n}`, {}); continue; }
        const g = ref(A, v, `${at} ${n}`), h = ref(B, q.get(n), `${at} ${n}`);
        if (!settled(g, h)) continue;
        if (g.required && !h.required) say("breaking", "response-property-optional", `${at} ${n}`, {});
        compareSchemas(A, B, g.schema ?? {}, h.schema ?? {}, "response", `${at} ${n}`, say);
      }
      for (const n of q.keys()) if (!p.has(n)) say("info", "response-header-added", `${at} ${n}`, {});
    };
    const xr = x.op.responses ?? {}, yr = y.op.responses ?? {};
    for (const s of Object.keys(xr)) { if (!own(yr, s)) say(/^2/.test(s) ? "breaking" : "review", "response-removed", `${k} ${s}`, {}); else { const ra = ref(A, xr[s], `${k} ${s}`), rb = ref(B, yr[s], `${k} ${s}`); if (settled(ra, rb)) { media(ra.content, rb.content, "response", `${k} ${s}`); headers(ra.headers, rb.headers, `${k} ${s}`); } } }
    for (const s of Object.keys(yr)) if (!own(xr, s)) say("info", "response-added", `${k} ${s}`, {});
    const sec = (d, o) => canonical(o.op.security ?? d.security ?? []);
    if (sec(A, x) !== sec(B, y)) {
      const open = (s) => s === "[]" || JSON.parse(s).some((r) => Object.keys(r).length === 0);
      const from = sec(A, x), to = sec(B, y);
      say("breaking", !open(from) && open(to) ? "auth-weakened" : "auth-required", k, { from: JSON.parse(from), to: JSON.parse(to), ...(!open(from) && open(to) ? { security: true } : {}) });
    }
  }
  for (const k of ob.keys()) if (!oa.has(k)) say("info", "operation-added", k, {});
  const sa = A.components.securitySchemes ?? {}, sb = B.components.securitySchemes ?? {};
  for (const n of Object.keys(sa)) if (canonical(sa[n]) !== canonical(own(sb, n) ?? null)) say("breaking", "security-scheme-changed", n, {});
}

/** Every file of the base revision counts as applied: production may already hold it. */
function compareMigrations(a, b, add) {
  const dir = b?.dir ?? a.dir, say = (sev, code, where, detail) => add(sev, code, `${dir}${where}`, detail);
  if (!b) { say("breaking", "migrations-removed", "", { files: a.files.length }); return; }
  const fa = new Map((a?.files ?? []).map((f) => [f.name, f])), fb = new Map(b.files.map((f) => [f.name, f]));
  const top = Math.max(0, ...[...fa.values()].map((f) => f.slot ?? 0));
  const fresh = b.files.filter((f) => !fa.has(f.name));
  for (const [n, f] of fa) {
    const now = fb.get(n);
    if (!now) { const to = fresh.find((x) => x.sha256 === f.sha256); say("breaking", to ? "applied-migration-renamed" : "applied-migration-removed", n, to ? { to: to.name } : {}); }
    else if (now.sha256 !== f.sha256) say("breaking", "applied-migration-edited", n, {});
  }
  for (const f of fresh) if (f.slot !== null && f.slot <= top) say("breaking", "migration-inserted-below-head", f.name, { slot: f.slot, head: top });
  const old = new Set((a?.problems ?? []).map(canonical));
  for (const p of b.problems) if (!old.has(canonical(p))) say("breaking", p.code, p.file ?? "", { ...p });
  if (!b.replay.ok) { if (a?.replay.ok !== false || canonical(a.replay) !== canonical(b.replay)) say("breaking", b.replay.refused ? "migration-refused" : "migration-fails", b.replay.file ?? "", { ...(b.replay.refused ? { refused: b.replay.refused } : { error: b.replay.error }) }); }
  const before = a?.schema, after = b.schema;
  const existed = (t) => !!own(before?.tables, t);
  const now = new Map();                                             // a table renamed on the way is still the same table
  for (const f of fresh) for (const st of f.statements) {
    if (st.kind === "rename-table") { now.set(st.to, now.get(st.table) ?? st.table); now.set(st.table, null); continue; }
    const s = { ...st, table: now.has(st.table) ? now.get(st.table) : st.table };
    if (!s.table || !existed(s.table)) continue;
    if (s.kind === "add-column" && s.not_null && !s.has_default) say("breaking", "add-column-not-null-without-default", f.name, { table: s.table, column: s.column });
    if (s.kind === "delete") say("breaking", "existing-rows-deleted", f.name, { table: s.table });
    if (s.kind === "update" || s.kind === "upsert") say("review", "existing-rows-rewritten", f.name, { table: s.table });
    // The final schema can look the same: a column dropped and added again is empty.
    if (s.kind === "drop-column" && own(own(before.tables, s.table).columns, s.column) && own(own(after?.tables, s.table)?.columns, s.column)) say("breaking", "existing-column-data-dropped", f.name, { table: s.table, column: s.column });
    if (s.kind === "rename-column" && own(own(before.tables, s.table).columns, s.column) && own(own(after?.tables, s.table)?.columns, s.column)) say("breaking", "existing-column-data-moved", f.name, { table: s.table, column: s.column, to: s.to });
    if (s.kind === "drop-table" && own(after?.tables, s.table)) say("review", "existing-table-rebuilt", f.name, { table: s.table });
    if (s.kind === "create-unique-index") say("review", "unique-index-on-existing-table", f.name, { table: s.table });
  }
  if (!before || !after) return;
  // The Worker still running the base revision reads and writes the new schema.
  for (const [t, x] of Object.entries(before.tables)) {
    const y = own(after.tables, t);
    if (!y) { say("breaking", "table-removed", ` ${t}`, {}); continue; }
    for (const [c, p] of Object.entries(x.columns)) {
      const q = own(y.columns, c), w = ` ${t}.${c}`;
      if (!q) { say("breaking", "column-removed", w, {}); continue; }
      if (p.type !== q.type) say("breaking", "column-type-changed", w, { from: p.type, to: q.type });
      if (!p.not_null && q.not_null) say("breaking", "column-now-not-null", w, {});
      if (p.default !== null && q.default === null && q.not_null) say("breaking", "column-default-removed", w, {});
      else if (p.default !== q.default) say("review", "column-default-changed", w, { from: p.default, to: q.default });
      if (p.pk !== q.pk) say("breaking", "primary-key-changed", w, { from: p.pk, to: q.pk });
    }
    let added = false;
    for (const [c, q] of Object.entries(y.columns)) if (!own(x.columns, c)) { added = true; if (q.not_null && q.default === null && !q.pk) say("breaking", "column-added-required", ` ${t}.${c}`, {}); else say("info", "column-added", ` ${t}.${c}`, {}); }
    for (const u of y.unique) if (!x.unique.includes(u)) say("review", "unique-constraint-added", ` ${t}`, { columns: u });
    for (const u of x.unique) if (!y.unique.includes(u)) say("review", "unique-constraint-removed", ` ${t}`, { columns: u });
    for (const k of y.foreign_keys) if (!x.foreign_keys.includes(k)) say("review", "foreign-key-added", ` ${t}`, { key: k });
    if (!added && canonical(x.columns) === canonical(y.columns) && x.definition !== y.definition) say("review", "table-definition-changed", ` ${t}`, {});
  }
  for (const t of Object.keys(after.tables)) if (!existed(t)) say("info", "table-added", ` ${t}`, {});
  for (const [n, v] of Object.entries(before.views)) { const w = own(after.views, n); if (!w) { if (!own(after.tables, n)) say("breaking", "view-removed", ` ${n}`, {}); } else if (w.definition !== v.definition) say("review", "view-changed", ` ${n}`, {}); }
  for (const [n, g] of Object.entries(after.triggers)) { const p = own(before.triggers, n); if (existed(g.table) && p?.definition !== g.definition) say("review", p ? "trigger-changed" : "trigger-on-existing-table", ` ${n}`, { table: g.table }); }
  for (const [n, g] of Object.entries(before.triggers)) if (!own(after.triggers, n) && own(after.tables, g.table)) say("review", "trigger-removed", ` ${n}`, { table: g.table });
}

/** Compares two surfaces. `breaking` is what stops an existing client, or the Worker already running. */
export function compareSurfaces(a, b, { policy = DEFAULT_POLICY } = {}) {
  for (const s of [a, b]) { const e = validateSurface(s); if (e.length) throw new Error(`bad_surface: ${e.join(",")}`); }
  const ref = checkPolicy(policy);
  if (a.policy.sha256 !== ref.sha256 || b.policy.sha256 !== ref.sha256 || canonical(a.extractor) !== canonical(b.extractor)) throw new Error("not_comparable: the surfaces were extracted by different versions or policies");
  const changes = [];
  const add = (area) => (severity, code, subject, detail = {}) => changes.push({ area, severity, code, subject: subject.trim(), detail });
  compareRoutes(a, b, policy.guards.levels, add("routes"));
  for (const f of [...new Set([...Object.keys(a.schemas), ...Object.keys(b.schemas)])].sort(cmp)) {
    const x = a.schemas[f], y = b.schemas[f];
    if (!x) add("schemas")("info", "schema-document-added", f);
    else if (!y) add("schemas")("breaking", "schema-document-removed", f);
    else if (!y.ok) { if (x.ok) add("schemas")("breaking", "schema-document-unreadable", f, { error: y.error }); }
    else if (x.ok) compareOpenapi(f, x.document, y.document, add("schemas"));
  }
  for (const d of policy.migrations) { const x = a.migrations.find((m) => m.dir === d), y = b.migrations.find((m) => m.dir === d); if (x || y) compareMigrations(x, y, add("migrations")); }
  // A dispatcher condition nobody could read may hide a change.
  const unread = (s) => new Set(s.unread_conditions.map((u) => `${u.file} ${u.condition}`));
  const had = unread(a);
  for (const u of unread(b)) if (!had.has(u)) add("routes")("review", "condition-not-read", u);
  const hidden = new Set(a.excluded_sources.map((x) => x.path));
  for (const x of b.excluded_sources) if (!hidden.has(x.path)) add("routes")("review", "source-not-indexed", x.path, { rule: x.rule });
  const rank = { breaking: 0, review: 1, info: 2 };
  const uniq = [...new Map(changes.map((c) => [canonical(c), c])).values()].sort((x, y) => rank[x.severity] - rank[y.severity] || cmp(x.area, y.area) || cmp(x.subject, y.subject) || cmp(x.code, y.code));
  const count = (s) => uniq.filter((c) => c.severity === s).length;
  const body = { schema: DIFF_SCHEMA, status: "provisional", admission: "candidate", base: { commit: a.commit, surface_sha256: a.surface_sha256 }, head: { commit: b.commit, surface_sha256: b.surface_sha256 }, extractor: { ...EXTRACTOR }, policy: ref, counts: { breaking: count("breaking"), review: count("review"), info: count("info") }, changes: uniq };
  return { ...body, diff_sha256: sha256(canonical(body)) };
}

export function main(argv = process.argv.slice(2), { log = console.log, err = console.error } = {}) {
  const usage = "usage: api-surface.mjs (--rev R | --base A --head B) [--repo DIR] [--out FILE] [--json]";
  const opt = { repo: ".", rev: null, base: null, head: null, out: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") opt.json = true;
    else if (["--repo", "--rev", "--base", "--head", "--out"].includes(argv[i]) && argv[i + 1] !== undefined) opt[argv[i].slice(2)] = argv[++i];
    else { err(usage); return 2; }
  }
  if (!(opt.rev && !opt.base && !opt.head) && !(!opt.rev && opt.base && opt.head)) { err(usage); return 2; }
  try {
    if (opt.out && !outsideRepo(opt.repo, opt.out)) { err("refused: --out must be outside the repository"); return 1; }
    const get = (r) => extractSurface(pinnedSnapshot(opt.repo, r));
    const doc = opt.rev ? get(opt.rev) : compareSurfaces(get(opt.base), get(opt.head));
    if (opt.out) fs.writeFileSync(opt.out, JSON.stringify(doc, null, 1) + "\n");
    if (opt.json) log(JSON.stringify(doc, null, 1));
    else if (opt.rev) log(`surface of ${doc.commit}: ${doc.routes.length} routes, ${Object.keys(doc.schemas).length} schema documents, ${doc.migrations.map((m) => `${m.files.length} files in ${m.dir}${m.replay.ok ? "" : " (replay failed)"}`).join(", ")}, surface ${doc.surface_sha256}`);
    else { log(`${doc.base.commit} -> ${doc.head.commit}: ${doc.counts.breaking} breaking, ${doc.counts.review} to review, ${doc.counts.info} info`); for (const c of doc.changes) if (c.severity !== "info") log(`${c.severity.toUpperCase().padEnd(8)} ${c.code}  ${c.subject}  ${JSON.stringify(c.detail)}`); }
    return doc.schema === DIFF_SCHEMA && doc.counts.breaking ? 3 : 0;
  } catch (e) { err(`refused: ${String(e.message).split("\n")[0]}`); return 1; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
