#!/usr/bin/env node
// Compare the assertions of two CI intelligence artifacts (INT-009, #1077).
//
//   node tools/intel/ci/compare.mjs <before.jsonl> <after.jsonl>
//
// Identities are the cross-run keys (tk_/ak_). A key in both runs is
// unchanged. A key only in one run is removed or added. Renames are never
// merged: a removed and an added assertion in the same suite are reported as
// a *rename candidate* when their names are similar (similarity >= 0.6) or
// they hold the same ordinal, and both identities stay as they are. A suite
// whose key changed (moved file or renamed suite id) is reported as a test
// rename candidate when its file or its suite id still matches.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { validateArtifact } from "./schema.mjs";

export const SIMILARITY = 0.6;
// Cost bounds: names are compared on their first NAME_CHARS characters, and
// at most MAX_PAIRS name pairs are scored per comparison. Past that, only
// same_ordinal candidates are reported and the result says it was limited.
export const NAME_CHARS = 200;
export const MAX_PAIRS = 250_000;

/** Normalised Levenshtein similarity in [0, 1]. */
export function similarity(a, b) {
  a = String(a).slice(0, NAME_CHARS); b = String(b).slice(0, NAME_CHARS);
  if (a === b) return 1;
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.round((1 - prev[n] / Math.max(m, n)) * 1000) / 1000;
}

const parse = (text) => text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

function index(records) {
  const tests = new Map(), byTest = new Map();
  for (const r of records) {
    if (r.schema === "ci-intel/test/1") { tests.set(r.id, r); byTest.set(r.key, { test: r, assertions: new Map() }); }
  }
  for (const r of records) {
    if (r.schema !== "ci-intel/assertion/1") continue;
    const t = tests.get(r.test);
    byTest.get(t.key).assertions.set(r.key, r);
  }
  return byTest;
}

/** Compares two validated record lists. */
export function compareRecords(before, after) {
  const A = index(before), B = index(after);
  const out = { tests: { unchanged: 0, added: [], removed: [], rename_candidates: [] }, assertions: { unchanged: 0, added: 0, removed: 0, rename_candidates: [], not_compared: [] }, limited: false };
  let pairs = 0;
  for (const [k, b] of B) if (!A.has(k)) out.tests.added.push({ key: k, suite: b.test.suite, source_path: b.test.source_path });
  for (const [k, a] of A) {
    if (!B.has(k)) { out.tests.removed.push({ key: k, suite: a.test.suite, source_path: a.test.source_path }); continue; }
    out.tests.unchanged++;
    const b = B.get(k);
    // Check records can be left out for size (emit.mjs fitBytes). That is no removal and no addition.
    // Two runs without any are equal: many suites print their checks in a form that is not recorded.
    if (!a.assertions.size !== !b.assertions.size && [a, b].some((x) => !x.assertions.size && x.test.checks_total > 0)) { out.assertions.not_compared.push(a.test.suite); continue; }
    const gone = [...a.assertions.values()].filter((x) => !b.assertions.has(x.key));
    const fresh = [...b.assertions.values()].filter((x) => !a.assertions.has(x.key));
    out.assertions.unchanged += a.assertions.size - gone.length;
    out.assertions.removed += gone.length; out.assertions.added += fresh.length;
    const used = new Set();
    // Past the pair budget, only same-position candidates are looked up,
    // by ordinal, without visiting every pair.
    if (pairs + gone.length * fresh.length > MAX_PAIRS) {
      out.limited = true;
      const byOrdinal = new Map(fresh.map((f) => [f.ordinal, f]));
      for (const g of gone) {
        const f = byOrdinal.get(g.ordinal);
        if (f && !used.has(f.key)) { used.add(f.key); out.assertions.rename_candidates.push({ suite: a.test.suite, from_key: g.key, to_key: f.key, from_name: g.name, to_name: f.name, similarity: null, basis: "same_ordinal" }); }
      }
      continue;
    }
    for (const g of gone) {
      let best = null;
      for (const f of fresh) {
        if (used.has(f.key)) continue;
        // Names whose lengths differ too much cannot reach SIMILARITY, so
        // they are not scored; nor is any pair past MAX_PAIRS.
        const la = Math.min(g.name.length, NAME_CHARS), lb = Math.min(f.name.length, NAME_CHARS);
        const reachable = 1 - Math.abs(la - lb) / Math.max(la, lb, 1) >= SIMILARITY;
        let s = 0;
        if (reachable) { if (pairs < MAX_PAIRS) { pairs++; s = similarity(g.name, f.name); } else out.limited = true; }
        const basis = s >= SIMILARITY ? "similar_name" : g.ordinal === f.ordinal ? "same_ordinal" : null;
        if (basis && (!best || s > best.s)) best = { f, s, basis };
      }
      if (best) {
        used.add(best.f.key);
        out.assertions.rename_candidates.push({ suite: a.test.suite, from_key: g.key, to_key: best.f.key, from_name: g.name, to_name: best.f.name, similarity: best.s, basis: best.basis });
      }
    }
  }
  for (const r of out.tests.removed) {
    const m = out.tests.added.find((x) => x.suite === r.suite || x.source_path === r.source_path);
    if (m) out.tests.rename_candidates.push({ from_key: r.key, to_key: m.key, from: `${r.source_path}#${r.suite}`, to: `${m.source_path}#${m.suite}`, basis: m.suite === r.suite ? "same_suite_id" : "same_source_path" });
  }
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [a, b] = process.argv.slice(2);
  if (!a || !b) { console.error("usage: compare.mjs <before.jsonl> <after.jsonl>"); process.exit(2); }
  const ta = fs.readFileSync(a, "utf8"), tb = fs.readFileSync(b, "utf8");
  for (const [f, t] of [[a, ta], [b, tb]]) {
    const v = validateArtifact(t);
    if (!v.ok) { console.log(JSON.stringify({ file: f, ok: false, errors: v.errors })); process.exit(1); }
  }
  console.log(JSON.stringify(compareRecords(parse(ta), parse(tb)), null, 2));
}
