// Test-to-source and test-to-requirement mapping (INT-034, #1102).
//
// Inputs, all for ONE commit:
//   index        an INT-035 code index (intel.code-index.v1) of the commit
//   records      INT-007/008/009 CI records (provenance, test, assertion, …)
//   suites       { [suite id]: { description, owner } } from test/run.mjs
//                SUITES and test/manifest.json (suiteMetaFromRepo), or a fixture
//   requirements a catalogue: { ids: Set of "#N" issue refs known to exist,
//                aliases: { "INT-001": "#1069", … } } (requirementsFromRepo)
//   suiteCoverage optional { [suite id]: { [path]: [covered line numbers] } }.
//                INT-009 records coverage per job, not per suite, so CI
//                records alone never produce coverage links.
// Output: intel.test-map.v1. Each assertion gets links with a basis, a
// confidence and the evidence they came from, and an `unresolved` list for
// candidates that were not linked because they were ambiguous or unknown.
// Nothing is guessed: an ambiguous candidate is never resolved by picking.

import { dependencies } from "./index.mjs";

const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

export const SCHEMA = "intel.test-map.v1";

/** Confidence by basis. Fixed numbers so a consumer can threshold them. */
export const CONFIDENCE = Object.freeze({
  coverage_symbol: 0.95,   // per-suite coverage hit lines inside the symbol
  coverage_file: 0.9,      // per-suite coverage loaded the file
  name_match_direct: 0.8,  // the assertion names a symbol of a directly imported file
  name_match_transitive: 0.6,
  static_import: 0.6,      // the suite file imports the source file
  transitive_import: 0.3,  // reached through other imports
  explicit_name: 0.9,      // a requirement id written in the assertion name
  suite_description: 0.7,  // in the suite's runner description
  manifest_owner: 0.6,     // the manifest owner of the suite
});

const ISSUE = /(?<![\w#])#(\d{1,6})\b/g;
const INT_ID = /\bINT-(\d{3})\b/g;

/** Requirement ids in a text, in order, de-duplicated: "#123" and "INT-012". */
export function requirementRefs(text) {
  const out = [];
  for (const m of String(text || "").matchAll(ISSUE)) out.push("#" + Number(m[1]));
  for (const m of String(text || "").matchAll(INT_ID)) out.push("INT-" + m[1]);
  return [...new Set(out)];
}

/**
 * Identifier-like tokens in an assertion name that may name a symbol:
 * `backticked`, called(), dotted.member, camelCase, snake_case or
 * CONSTANT_CASE. Plain English words ("build", "store") are not candidates,
 * because matching them would link on prose.
 */
export function symbolTokens(name) {
  const out = new Set();
  const s = String(name || "");
  // A backticked span counts only when it is itself a name, a dotted name or
  // a call: `foo`, `a.b`, `foo()`; a backticked command line does not.
  for (const m of s.matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(\))?`/g)) for (const t of m[1].split(".")) out.add(t);
  // A call is `name(` with no space: "changes (none…" in prose is not a call,
  // and neither is a plural written "event(s)".
  for (const m of s.matchAll(/([A-Za-z_$][\w$]*)\((?!s\))/g)) out.add(m[1]);
  for (const m of s.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const t = m[0];
    if (/[a-z][A-Z]/.test(t) || /^[A-Za-z]+_[\w]+$/.test(t) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(t)) out.add(t);
  }
  return [...out];
}

function byKind(records) {
  const k = Object.create(null);
  for (const r of records) (k[r.schema?.split("/")[1]] ||= []).push(r);
  return k;
}

/**
 * Builds the map. Refuses records whose provenance commit is not the index
 * commit (revision_mismatch), and records with zero or several provenance
 * records (bad_provenance).
 */
export function mapTests({ index, records, suites = {}, requirements = { ids: null, aliases: {} }, suiteCoverage = null }) {
  const k = byKind(records);
  if (!k.provenance || k.provenance.length !== 1) throw new Error("bad_provenance");
  const prov = k.provenance[0];
  if (prov.commit !== index.commit) throw new Error("revision_mismatch");
  const tests = new Map((k.test || []).map((t) => [t.id, t]));

  // Exported symbols by name, over the whole revision.
  const symbolsByName = new Map();
  for (const [p, f] of Object.entries(index.files)) if (f.language === "js") for (const s of f.symbols) {
    if (!symbolsByName.has(s.name)) symbolsByName.set(s.name, []);
    symbolsByName.get(s.name).push({ path: p, name: s.name, kind: s.kind, line: s.line, end_line: s.end_line, exported: s.exported });
  }

  const suiteCache = new Map();
  const suiteLinks = (t) => {
    if (suiteCache.has(t.id)) return suiteCache.get(t.id);
    const file = own(index.files, t.source_path);
    const direct = new Map();
    if (file) for (const i of file.imports) if (i.resolved && !direct.has(i.resolved)) direct.set(i.resolved, i);
    const closure = file ? dependencies(index, t.source_path) : [];
    const files = [];
    for (const p of closure) {
      const d = direct.get(p);
      files.push(d
        ? { path: p, basis: "static_import", confidence: CONFIDENCE.static_import, evidence: { import_line: d.line, specifier: d.specifier } }
        : { path: p, basis: "transitive_import", confidence: CONFIDENCE.transitive_import, evidence: { via: viaPath(index, t.source_path, p) } });
    }
    const cov = own(suiteCoverage, t.suite) || null;
    if (cov) for (const f of files) if (own(cov, f.path)?.length) Object.assign(f, { basis: "coverage_file", confidence: CONFIDENCE.coverage_file, evidence: { ...f.evidence, covered_lines: cov[f.path].length } });
    const res = { files, inClosure: new Set(closure), direct, cov, indexed: !!file };
    suiteCache.set(t.id, res);
    return res;
  };

  const resolveReq = (id) => {
    const issue = id.startsWith("INT-") ? own(requirements.aliases, id) : id;
    if (!issue) return { ok: false, reason: "unknown_requirement" };
    if (requirements.ids && !requirements.ids.has(issue)) return { ok: false, reason: "unknown_requirement" };
    return { ok: true, issue };
  };

  const out = [];
  for (const a of k.assertion || []) {
    const t = tests.get(a.test);
    if (!t) { out.push(entry(a, null, [], [], [], [{ kind: "suite", reason: "test_record_missing" }])); continue; }
    const S = suiteLinks(t);
    const unresolved = [];
    if (!S.indexed) unresolved.push({ kind: "suite", reason: "suite_not_indexed", path: t.source_path });

    // Symbols named in the assertion, restricted to the suite's import closure.
    const symbols = [];
    for (const tok of symbolTokens(a.name)) {
      const all = symbolsByName.get(tok) || [];
      const inScope = all.filter((s) => S.inClosure.has(s.path));
      if (inScope.length === 1) {
        const s = inScope[0];
        const direct = S.direct.has(s.path);
        const lines = own(S.cov, s.path) || [];
        const hit = lines.some((n) => n >= s.line && n <= s.end_line);
        symbols.push({
          ...s,
          basis: hit ? "coverage_symbol" : direct ? "name_match_direct" : "name_match_transitive",
          confidence: hit ? CONFIDENCE.coverage_symbol : direct ? CONFIDENCE.name_match_direct : CONFIDENCE.name_match_transitive,
          evidence: { token: tok, ...(hit ? { covered_lines_in_symbol: lines.filter((n) => n >= s.line && n <= s.end_line).length } : {}) },
        });
      } else if (inScope.length > 1) {
        unresolved.push({ kind: "symbol", token: tok, reason: "ambiguous", candidates: inScope.map((s) => ({ path: s.path, line: s.line })) });
      } else if (all.length) {
        unresolved.push({ kind: "symbol", token: tok, reason: "not_in_import_closure", candidates: all.map((s) => ({ path: s.path, line: s.line })) });
      }
    }

    // Requirements: from the assertion name, the suite description, the manifest owner.
    const reqs = new Map();
    const meta = own(suites, t.suite) || {};
    const sources = [["explicit_name", a.name], ["suite_description", meta.description], ["manifest_owner", meta.owner]];
    for (const [basis, text] of sources) for (const id of requirementRefs(text)) {
      const r = resolveReq(id);
      if (!r.ok) { if (!unresolved.some((u) => u.kind === "requirement" && u.ref === id)) unresolved.push({ kind: "requirement", ref: id, reason: r.reason, source: basis }); continue; }
      const prev = reqs.get(r.issue);
      if (!prev || CONFIDENCE[basis] > prev.confidence) reqs.set(r.issue, { id: r.issue, ref: id, basis, confidence: CONFIDENCE[basis], verified: !!requirements.ids, evidence: { field: basis } });
    }
    out.push(entry(a, t, S.files, symbols, [...reqs.values()], unresolved));
  }

  return {
    schema: SCHEMA,
    commit: index.commit,
    index_extractor: index.extractor,
    artifact: { provenance: prov.id, run_id: prov.run_id, commit: prov.commit, source_trust: prov.source_trust },
    coverage: suiteCoverage ? "per_suite" : "none",
    assertions: out,
    summary: summarise(out),
  };
}

function entry(a, t, files, symbols, requirements, unresolved) {
  return {
    key: a.key, name: a.name, occurrence: a.occurrence, outcome: a.outcome,
    test_key: t?.key ?? null, suite: t?.suite ?? null, source_path: a.source_path,
    source_line: a.source_line, source_line_status: a.source_line_status,
    files, symbols, requirements, unresolved,
  };
}

/** One import path from a suite to a file, for transitive evidence. */
function viaPath(index, from, to) {
  const fwd = new Map();
  for (const [a, b] of index.edges) { if (!fwd.has(a)) fwd.set(a, []); fwd.get(a).push(b); }
  const prev = new Map([[from, null]]), q = [from];
  while (q.length) { const x = q.shift(); if (x === to) break; for (const y of fwd.get(x) || []) if (!prev.has(y)) { prev.set(y, x); q.push(y); } }
  const path = []; for (let x = to; x !== null && x !== undefined; x = prev.get(x)) path.unshift(x);
  return path;
}

function summarise(list) {
  const s = { assertions: list.length, with_symbol: 0, with_requirement: 0, with_file: 0, unresolved_ambiguous: 0, unresolved_unknown_requirement: 0 };
  for (const a of list) {
    if (a.symbols.length) s.with_symbol++;
    if (a.requirements.length) s.with_requirement++;
    if (a.files.length) s.with_file++;
    if (a.unresolved.some((u) => u.reason === "ambiguous")) s.unresolved_ambiguous++;
    if (a.unresolved.some((u) => u.reason === "unknown_requirement")) s.unresolved_unknown_requirement++;
  }
  return s;
}

/** Files the requirement links come from (suiteMetaFromRepo, requirementsFromInterfaces). */
export const METADATA_PATHS = Object.freeze(["test/run.mjs", "test/manifest.json", "tools/intel/contracts/interfaces.v1.json"]);

/**
 * Which mapped assertions must be recomputed after an INT-035 update to
 * `index`. Returns assertion keys, sorted, without repeats:
 *   - the suite file, a linked file or a linked symbol's file is in
 *     delta.affected;
 *   - the file of an unresolved candidate was itself changed or deleted;
 *   - an added or changed file of `index` defines a symbol the name mentions,
 *     which can add a link or make one ambiguous;
 *   - a METADATA_PATHS file was added, changed or deleted: every assertion,
 *     because a requirement link can appear on any of them.
 * `changedPaths` adds paths the index scope does not cover, for example the
 * metadata files of an index limited to src/.
 */
export function invalidated(map, delta, { index, changedPaths = [] } = {}) {
  if (!index?.files) throw new Error("index_required");
  const direct = new Set([...delta.added, ...delta.changed, ...delta.deleted, ...changedPaths]);
  const all = METADATA_PATHS.some((p) => direct.has(p));
  const hit = new Set([...delta.affected, ...changedPaths]);
  const defined = new Set();
  for (const p of direct) { const f = own(index.files, p); if (f?.language === "js") for (const s of f.symbols) defined.add(s.name); }
  const stale = (a) => all || hit.has(a.source_path)
    || a.files.some((f) => hit.has(f.path)) || a.symbols.some((s) => hit.has(s.path))
    || a.unresolved.some((u) => u.candidates?.some((c) => direct.has(c.path)))
    || symbolTokens(a.name).some((t) => defined.has(t));
  return [...new Set(map.assertions.filter(stale).map((a) => a.key))].sort();
}

/** Suite descriptions and owners from this repository's runner and manifest. */
export function suiteMetaFromRepo({ runText, manifest }) {
  const out = Object.create(null);
  for (const m of runText.matchAll(/^\s*\["([\w.-]+)",\s*"((?:[^"\\]|\\.)*)"/gm)) out[m[1]] = { description: JSON.parse('"' + m[2] + '"'), owner: null };
  for (const e of manifest.entries || []) (out[e.id] ||= { description: null, owner: null }).owner = e.owner || null;
  return out;
}

/** INT-nnn to issue aliases from the INT-001 interface contract. */
export function requirementsFromInterfaces(interfaces, { ids = null } = {}) {
  const aliases = {};
  for (const it of interfaces.items || []) if (/^INT-\d{3}$/.test(it.id) && Number.isInteger(it.issue)) aliases[it.id] = "#" + it.issue;
  return { ids, aliases };
}
