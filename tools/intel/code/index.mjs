// Revision-aware code index (INT-035, #1103).
//
// An index describes one commit:
//   files[path] = { blob, language, symbols, imports, chunks }
//   edges       resolved import edges between indexed files
// Everything in files[path] except imports[].resolved depends only on the
// file's blob and the extractor, so it is reused for every unchanged blob.
// imports[].resolved depends on which paths exist, so it is recomputed for
// changed files and for any file whose candidate targets were added or
// deleted. update() must give the same index, byte for byte, as build() on
// the same snapshot: digest(update(prev, s)) === digest(build(s)).

import crypto from "node:crypto";
import { structuralExtractor, byCodeUnit } from "./extract.mjs";
import { isHeldoutPath } from "../lib/heldout-policy.js";

export const SCHEMA = "intel.code-index.v1";
export const CHUNK_LINES = 60;
export const WINDOW_LINES = 40;

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Canonical JSON: sorted object keys, no whitespace. */
export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}
export const digest = (index) => sha256(canonical({ ...index, delta: undefined, parent: undefined }));

// A repository may hold files named "constructor" or "__proto__", so path maps
// have no prototype, and maps read back from JSON are read through own().
const pathMap = () => Object.create(null);
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

// ---------- import resolution (depends on the set of paths only) ----------

const EXTS = ["", ".js", ".mjs", ".cjs", "/index.js", "/index.mjs"];
const norm = (parts) => { const out = []; for (const p of parts) { if (p === "" || p === ".") continue; if (p === "..") { if (!out.length) return null; out.pop(); } else out.push(p); } return out.join("/"); };

/** Candidate target paths of a specifier, most specific first; [] for a package. */
export function candidates(fromPath, specifier) {
  if (specifier === "." || specifier === "..") specifier += "/";
  if (!specifier.startsWith("./") && !specifier.startsWith("../") && !specifier.startsWith("/")) return [];
  const clean = specifier.split(/[?#]/)[0];
  const base = clean.startsWith("/") ? clean.slice(1) : norm([...fromPath.split("/").slice(0, -1), ...clean.split("/")]);
  if (base === null) return [];
  if (base === "") return EXTS.filter((e) => e.startsWith("/")).map((e) => e.slice(1));
  return EXTS.map((e) => base + e);
}
const resolveOne = (fromPath, specifier, has) => candidates(fromPath, specifier).find(has) ?? null;

// ---------- chunks ----------

function chunksFor(path, text, extracted) {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const spans = [];
  const structured = ["js", "markdown", "sql"].includes(extracted.language);
  if (structured && extracted.symbols.length) {
    // Boundaries at each symbol's first line; a span runs to the next boundary.
    const starts = [...new Map(extracted.symbols.filter((x) => x.line <= lines.length).map((x) => [x.line, x.name])).entries()].sort((x, y) => x[0] - y[0]);
    if (starts.length && starts[0][0] > 1) spans.push([1, starts[0][0] - 1, null]);
    starts.forEach(([line, name], k) => spans.push([line, k + 1 < starts.length ? starts[k + 1][0] - 1 : lines.length, name]));
  } else if (lines.length) spans.push([1, lines.length, null]);
  const out = [];
  for (const [a, b, sym] of spans) {
    const size = structured ? CHUNK_LINES : WINDOW_LINES;
    for (let s = a; s <= b; s += size) {
      const e = Math.min(b, s + size - 1);
      const body = lines.slice(s - 1, e).join("\n");
      if (!body.trim()) continue;
      const d = sha256(body);
      out.push({ id: "ch_" + sha256(`${path}\n${s}\n${e}\n${d}`).slice(0, 32), start_line: s, end_line: e, digest: d, symbol: sym, text: body });
    }
  }
  return out;
}

// ---------- build and update ----------

function extractFile(snapshot, path, extractor) {
  const text = snapshot.read(path);
  const x = extractor.extract(path, text.replace(/^\uFEFF/, "")); // a byte order mark is content for the digest, not for the parser
  return {
    blob: snapshot.blob(path),
    language: x.language,
    symbols: x.symbols.map((s) => ({ name: s.name, kind: s.kind, line: s.line, end_line: s.end_line, exported: !!s.exported })),
    imports: x.imports.map((i) => ({ specifier: i.specifier, line: i.line, kind: i.kind, resolved: null })),
    chunks: chunksFor(path, text, x),
  };
}

const extractorId = (e) => ({ name: e.name, version: e.version });

function finish(snapshot, extractor, files) {
  const edges = [];
  for (const p of Object.keys(files).sort()) for (const i of files[p].imports) if (i.resolved) edges.push([p, i.resolved]);
  const uniq = [...new Map(edges.map((e) => [e.join("\0"), e])).values()].sort((a, b) => byCodeUnit(a[0], b[0]) || byCodeUnit(a[1], b[1]));
  const sorted = pathMap();
  for (const p of Object.keys(files).sort()) sorted[p] = files[p];
  // The exclusion policy and the include list the paths were chosen under; null for a snapshot without them.
  return { schema: SCHEMA, commit: snapshot.commit, policy_sha256: snapshot.policy_sha256 ?? null, scope: snapshot.scope ?? null, extractor: extractorId(extractor), files: sorted, edges: uniq };
}

function resolveAll(files, paths) {
  const has = (p) => Object.prototype.hasOwnProperty.call(files, p);
  for (const p of paths) for (const i of files[p].imports) i.resolved = resolveOne(p, i.specifier, has);
}

/** Clean build of one snapshot. */
export function build(snapshot, { extractor = structuralExtractor } = {}) {
  const files = pathMap();
  for (const p of snapshot.paths()) if (!isHeldoutPath(p)) files[p] = extractFile(snapshot, p, extractor);
  resolveAll(files, Object.keys(files));
  return finish(snapshot, extractor, files);
}

const clone = (f) => ({ ...f, imports: f.imports.map((i) => ({ ...i })) });

/**
 * Incremental update from prev (the index of base) to snapshot.
 * Returns the new index with .parent and .delta (not part of the digest):
 *   delta.added / changed / deleted   by blob id
 *   delta.reresolved                  files whose import targets were recomputed
 *   delta.affected                    added + changed + deleted, plus every file
 *                                     that depends on one of them, transitively,
 *                                     in the old or the new graph
 *   delta.full_rebuild                true when the extractor changed
 * Refuses a prev that is not a valid index, or one built at another base
 * when opts.base is given (a stale base).
 */
export function update(prev, snapshot, { extractor = structuralExtractor, base = null } = {}) {
  if (!prev || prev.schema !== SCHEMA || !prev.files) throw new Error("bad_previous_index");
  if (base !== null && prev.commit !== base) throw new Error("stale_base");
  if (prev.extractor?.name !== extractor.name || prev.extractor?.version !== extractor.version) {
    const idx = build(snapshot, { extractor });
    const all = Object.keys(idx.files);
    const gone = Object.keys(prev.files).filter((p) => !idx.files[p]);
    return { ...idx, parent: prev.commit, delta: { added: all.filter((p) => !own(prev.files, p)), changed: all.filter((p) => own(prev.files, p)), deleted: gone, reresolved: all, affected: [...new Set([...all, ...gone])].sort(), full_rebuild: true } };
  }
  const now = snapshot.paths().filter((p) => !isHeldoutPath(p));
  const nowSet = new Set(now);
  const added = [], changed = [], unchanged = [];
  for (const p of now) { const old = own(prev.files, p); if (!old) added.push(p); else if (old.blob !== snapshot.blob(p)) changed.push(p); else unchanged.push(p); }
  const deleted = Object.keys(prev.files).filter((p) => !nowSet.has(p)).sort();

  const files = pathMap();
  for (const p of unchanged) files[p] = clone(own(prev.files, p));
  for (const p of [...added, ...changed]) files[p] = extractFile(snapshot, p, extractor);

  // A file keeps its resolution unless one of its candidate targets appeared or vanished.
  const flipped = new Set([...added, ...deleted]);
  const reresolve = new Set([...added, ...changed]);
  if (flipped.size) for (const p of unchanged) if (files[p].imports.some((i) => candidates(p, i.specifier).some((c) => flipped.has(c)))) reresolve.add(p);
  resolveAll(files, [...reresolve]);

  const idx = finish(snapshot, extractor, files);
  const seeds = [...added, ...changed, ...deleted];
  const affected = dependents([...prev.edges, ...idx.edges], seeds);
  return { ...idx, parent: prev.commit, delta: { added, changed, deleted, reresolved: [...reresolve].sort(), affected, full_rebuild: false } };
}

/** seeds plus every path that imports one of them, transitively. */
export function dependents(edges, seeds) {
  const rev = new Map();
  for (const [a, b] of edges) { if (!rev.has(b)) rev.set(b, new Set()); rev.get(b).add(a); }
  const seen = new Set(seeds), stack = [...seeds];
  while (stack.length) for (const d of rev.get(stack.pop()) || []) if (!seen.has(d)) { seen.add(d); stack.push(d); }
  return [...seen].sort();
}

/** Every path a file depends on, transitively (itself excluded). */
export function dependencies(index, path) {
  const fwd = new Map();
  for (const [a, b] of index.edges) { if (!fwd.has(a)) fwd.set(a, []); fwd.get(a).push(b); }
  const seen = new Set([path]), stack = [path];
  while (stack.length) for (const d of fwd.get(stack.pop()) || []) if (!seen.has(d)) { seen.add(d); stack.push(d); }
  seen.delete(path);
  return [...seen].sort();
}

/** Symbols named `name` in this revision, with their file and lines. */
export function findSymbol(index, name) {
  const out = [];
  for (const [p, f] of Object.entries(index.files)) for (const s of f.symbols) if (s.name === name) out.push({ path: p, ...s, commit: index.commit });
  return out;
}

/** All chunks of a revision, each with its provenance. */
export function chunks(index) {
  const out = [];
  for (const [p, f] of Object.entries(index.files)) for (const c of f.chunks) out.push({ ...c, path: p, commit: index.commit, blob: f.blob });
  return out;
}

/** Structural check of an index document (used before publish and on load). */
export function validateIndex(x) {
  const errs = [];
  if (!x || x.schema !== SCHEMA) errs.push("schema");
  if (typeof x?.commit !== "string" || !x.commit) errs.push("commit");
  if (x?.policy_sha256 !== null && !/^[0-9a-f]{64}$/.test(x?.policy_sha256 ?? "")) errs.push("policy");
  if (!x?.extractor?.name || !x?.extractor?.version) errs.push("extractor");
  if (!x?.files || typeof x.files !== "object") errs.push("files");
  else for (const [p, f] of Object.entries(x.files)) {
    if (!/^[0-9a-f]{40}$/.test(f.blob)) errs.push("blob:" + p);
    if (isHeldoutPath(p)) errs.push("heldout:" + p); // also in an index stored before the path was reserved
    for (const c of f.chunks || []) if (sha256(c.text) !== c.digest || c.start_line < 1 || c.end_line < c.start_line) errs.push("chunk:" + p);
    for (const i of f.imports || []) if (i.resolved !== null && !own(x.files, i.resolved)) errs.push("dangling:" + p);
  }
  if (!Array.isArray(x?.edges)) errs.push("edges");
  return errs;
}
