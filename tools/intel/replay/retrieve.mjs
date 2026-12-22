/* Repair retrieval at a historical cutoff (INT-042, #1110).
 *
 * Internal engineering-intelligence tooling. Pure: the caller passes the
 * corpus; this module reads no files. Given a failure description and a
 * cutoff, it returns earlier repairs that may help, ranked, each with its
 * source provenance, and, in a separate list, rejected solutions (INT-041)
 * that were already recorded at the cutoff. It never sees an answer key.
 *
 * Cutoff discipline: only records with time strictly before the cutoff are
 * considered, and every corpus statistic (document frequency, average
 * length) is computed from those records only, so later history cannot
 * shape a ranking.
 *
 * Methods:
 *   system   BM25F over the commit subject and the changed-path tokens
 *            (field weights and BM25 constants from params.json, tuned on
 *            the tune split only)
 *   lexical  BM25 over the subject only (baseline)
 *   recency  most recent repairs first (baseline)
 */
import { STATES } from "../memory/negative-knowledge.mjs";

export const METHODS = Object.freeze(["system", "lexical", "recency"]);
export const DEFAULT_PARAMS = Object.freeze({ k1: 1.2, b: 0.75, w_subject: 1, w_path: 1 });

const STOP = new Set(("a an and are as at be by for from has have in into is it its of on or that the this to was were will with " +
  "not no only than then when where which who why how all any each every one two per via vs out off our their them they " +
  "js mjs json md worker lib handlers test docs").split(" "));
const stem = (w) => w.replace(/(ies)$/, "y").replace(/(ing|ed|es|s)$/, "") || w;
export function tokens(text) {
  return String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem);
}
const pathTokens = (files) => files.flatMap((f) => tokens(f.replace(/[/._-]+/g, " ")));

/** Records strictly before the cutoff; optionally without those naming an issue (strict mode). */
export function visible(records, cutoff, { excludeIssue } = {}) {
  const t = Date.parse(cutoff);
  if (!Number.isFinite(t)) throw new TypeError("cutoff must be an ISO time");
  return records.filter((r) => Date.parse(r.time) < t && !(excludeIssue && r.issues.includes(excludeIssue)));
}

function bm25f(q, docs, fields, { k1, b }) {
  const N = docs.length;
  const avg = {};
  for (const [f] of fields) avg[f] = docs.reduce((s, d) => s + d[f].length, 0) / Math.max(1, N) || 1;
  const df = new Map();
  for (const d of docs) for (const w of new Set(fields.flatMap(([f]) => d[f]))) df.set(w, (df.get(w) || 0) + 1);
  return docs.map((d) => {
    let s = 0;
    for (const w of new Set(q)) {
      const n = df.get(w);
      if (!n) continue;
      let tf = 0;
      for (const [f, wt] of fields) {
        if (!wt) continue;
        const c = d[f].reduce((a, x) => a + (x === w), 0);
        tf += wt * c / (1 - b + b * d[f].length / avg[f]);
      }
      if (tf > 0) s += Math.log(1 + (N - n + 0.5) / (n + 0.5)) * tf / (k1 + tf);
    }
    return s;
  });
}

/**
 * retrieve({ query, cutoff, issue? }, corpus, { method, k, params, strict, memory, admissions, includeCandidates })
 * corpus: { records: [{ id, commit, time, subject, files, issues }] }
 * memory: an INT-041 memory (createMemory()); rejected records are listed only
 * when their provenance.recorded_at is before the cutoff.
 */
export function retrieve(q, corpus, { method = "system", k = 10, params = DEFAULT_PARAMS, strict = false, memory = null, admissions = [], includeCandidates = false } = {}) {
  if (!METHODS.includes(method)) throw new RangeError("unknown method");
  const pool = visible(corpus.records, q.cutoff, { excludeIssue: strict ? q.issue : undefined });
  const docs = pool.map((r) => ({ r, subject: tokens(r.subject), path: pathTokens(r.files) }));
  let scores;
  if (method === "recency") scores = docs.map((d) => Date.parse(d.r.time) / 1e12);
  else {
    const fields = method === "lexical" ? [["subject", 1]] : [["subject", params.w_subject], ["path", params.w_path]];
    scores = bm25f(tokens(q.query), docs, fields, params);
  }
  const ranked = docs.map((d, i) => ({ d, s: scores[i] }))
    .filter((x) => method === "recency" || x.s > 0)
    .sort((a, b) => b.s - a.s || Date.parse(b.d.r.time) - Date.parse(a.d.r.time) || (a.d.r.id < b.d.r.id ? -1 : 1))
    .slice(0, k);
  const repairs = ranked.map(({ d, s }) => ({
    id: d.r.id, commit: d.r.commit, time: d.r.time, score: Math.round(s * 1e6) / 1e6, subject: d.r.subject,
    provenance: { source: "git", commit: d.r.commit, committed_at: d.r.time, knowledge_state: "knowledge-candidate" },
  }));
  const out = { cutoff: q.cutoff, method, strict, considered: pool.length, repairs, rejected: [], retired: [] };
  if (memory) {
    const t = Date.parse(q.cutoff);
    const res = memory.query({ text: q.query }, { ctx: { now: q.cutoff }, admissions, includeCandidates });
    const known = (e) => Date.parse(e.record.provenance.recorded_at) < t;
    const brief = (e) => ({ id: e.id, state: e.state, label: e.label, approach: e.record.approach.summary, reason: e.record.reason.code,
      provenance: { source: "intel.rejected-solution/1", recorded_at: e.record.provenance.recorded_at, admitted: e.admitted } });
    out.rejected = res.rejected.filter(known).map(brief);
    out.retired = res.retired.filter(known).map(brief);
    if (out.rejected.some((e) => e.state === STATES.INVALIDATED)) throw new Error("invariant: invalidated rejection in rejected list");
  }
  return out;
}
