// Hybrid retrieval with file and line provenance (INT-036, #1104).
//
// Three local retrievers over the chunks of ONE published INT-035 revision:
//   lexical   BM25 over identifier-aware tokens of chunk text and path
//   semantic  cosine similarity of embeddings from an injected local embedder
//   graph     chunks that define a symbol the query names, and chunks of
//             files one import edge away from the best lexical/semantic files
// fused by reciprocal rank fusion (RRF). Filters run BEFORE scoring and
// again on every returned hit:
//   revision  the caller names the commit; another revision is refused
//   rights    rights(ref, "rag", at) must say permitted (default deny);
//             rightsFromLedger() asks the INT-023 ledger (#1091)
//   revoked   revoked(chunk) must be false. For admitted knowledge,
//             released.mjs answers it from the signed INT-029 notice (#1097)
// A filtered chunk is not in the corpus at all: it contributes to no IDF,
// no embedding neighbourhood and no graph expansion.
//
// Every hit carries path, start_line, end_line, commit, blob, chunk digest.
// verifyCitation() re-reads the lines from a snapshot of that commit.

import { chunks as allChunks, digest as indexDigest, sha256 } from "./index.mjs";
import { isHeldoutRecord } from "../lib/heldout-policy.js";
import { evaluate as evaluateRight } from "../lib/rights.js";

export const SCHEMA = "intel.retrieval.v1";
/** Part of every result. Raise it when ranking changes: the same query may then give other bytes. */
export const RETRIEVER = Object.freeze({ name: "intel-hybrid-rrf", version: "1" });
export const RRF_K = 60;
const NAMED_PER_FILE = 5;
export const MODES = Object.freeze(["lexical", "semantic", "graph"]);

// ---------- tokens ----------

/** Lower-case tokens; identifiers are split at camelCase, _, -, . and /. */
export function tokens(text) {
  const out = [];
  for (const w of String(text).match(/[A-Za-z0-9_$]+/g) || []) {
    const parts = w.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[\s_$]+/).filter(Boolean);
    for (const p of parts) { const t = p.toLowerCase(); if (t.length > 1 && !STOP.has(t)) out.push(t); }
    if (parts.length > 1) { const whole = w.toLowerCase(); if (!STOP.has(whole)) out.push(whole); }
  }
  return out;
}
const STOP = new Set("the a an and or of to in is it for on with as by be at this that from are was not no if then else return const let var function export import new true false null undefined".split(" "));

// ---------- embedders ----------

/**
 * Deterministic local embedder: hashed character trigrams of the tokens,
 * L2-normalised. It is NOT a learned model and captures spelling overlap,
 * not meaning. It stands in until a model is qualified (INT-051, INT-054);
 * any embedder with { name, version, dim, embed(text) -> Float64Array } fits.
 */
export function hashedNgramEmbedder({ dim = 512 } = {}) {
  return {
    name: "hashed-ngram", version: "1", dim, learned: false,
    embed(text) {
      const v = new Float64Array(dim);
      for (const t of tokens(text)) {
        const s = `^${t}$`;
        for (let i = 0; i + 3 <= s.length; i++) { let h = 2166136261; for (let j = i; j < i + 3; j++) { h ^= s.charCodeAt(j); h = Math.imul(h, 16777619); } v[(h >>> 0) % dim] += 1; }
      }
      let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1;
      for (let i = 0; i < dim; i++) v[i] /= n;
      return v;
    },
  };
}
const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// ---------- filters ----------

export const DENY_ALL = Object.freeze((/* ref, use, at */) => ({ permitted: false, reason: "no_rights_adapter" }));

/**
 * Rights from the INT-023 ledger and the INT-022 crosswalk. A file is the
 * resource { system: "git", uri: "repo://<repository>/<path>" }; any other ref
 * is a crosswalk id as it stands. A file the crosswalk does not know has no
 * right: nothing is inferred from its folder or its repository.
 */
export function rightsFromLedger(ledger, crosswalk, { repository }) {
  if (typeof repository !== "string" || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository)) throw new Error("bad_repository");
  const known = new Map(); // answers for one time and one state of the two logs
  let key = null;
  return (ref, use, at) => {
    const now = [at, ledger.log.length, crosswalk.log.length].join();
    if (now !== key) { known.clear(); key = now; }
    const k = `${use} ${ref}`;
    if (!known.has(k)) known.set(k, evaluateRight(ledger, crosswalk, ref.startsWith("code:") ? { kind: "resource", system: "git", uri: `repo://${repository}/${ref.slice(5)}` } : ref, use, at));
    return known.get(k);
  };
}

/** A synthetic rights adapter: grants by path prefix, for fixtures. */
export function rightsByPrefix(grants) {
  return (ref, use) => {
    const g = grants.find((x) => ref.startsWith("code:" + x.prefix) && x.uses.includes(use));
    return g ? { permitted: true, reason: "granted" } : { permitted: false, reason: "no_record" };
  };
}
/** A revocation adapter from lists of paths, blobs and chunk digests. */
export function revocationList({ paths = [], blobs = [], digests = [] } = {}) {
  const P = new Set(paths), B = new Set(blobs), D = new Set(digests);
  return (c) => P.has(c.path) || B.has(c.blob) || D.has(c.digest);
}

// ---------- retriever ----------

const refOf = (c) => c.record_id ?? "code:" + c.path;
const notChecked = () => false;

/**
 * createRetriever({ index, embedder, rights, revoked, heldout, at, corpus })
 *   rights   (ref, use, at) -> { permitted, reason }; default deny
 *   revoked  (chunk) -> boolean; checked at build and on every hit
 *   at       a fixed time for rights checks. Without it each check uses the
 *            time it runs at, so rights that expire later stop being served.
 *   heldout  Set of restricted record identifiers and digests
 *   corpus   what is searched: the index's chunks unless given. released.mjs
 *            passes the passages of admitted records, which also carry
 *            record_id (their rights ref), title, ref and admission.
 * Returns { commit, excluded, search(query, { commit, k, modes, at }) }.
 */
export function createRetriever({ index, embedder = hashedNgramEmbedder(), rights = DENY_ALL, revoked = notChecked, heldout, at = null, corpus = allChunks(index) }) {
  const builtAt = at ?? new Date().toISOString();
  const excluded = { rights: 0, revoked: 0, heldout: 0 };
  const admitted = [];
  for (const c of corpus) {
    if (isHeldoutRecord(c, heldout)) { excluded.heldout++; continue; }
    const r = rights(refOf(c), "rag", builtAt);
    if (!r || r.permitted !== true) { excluded.rights++; continue; }
    if (revoked(c)) { excluded.revoked++; continue; }
    admitted.push(c);
  }
  // Lexical statistics over the admitted corpus only.
  const head = (c) => [c.symbol, c.title].filter(Boolean).join("\n");
  const docs = admitted.map((c) => { const t = tokens(c.path + "\n" + head(c) + "\n" + c.text); const tf = new Map(); for (const x of t) tf.set(x, (tf.get(x) || 0) + 1); return { tf, len: t.length }; });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const avg = docs.reduce((s, d) => s + d.len, 0) / (docs.length || 1);
  const N = docs.length;
  const vecs = admitted.map((c) => embedder.embed(head(c) + "\n" + c.text));
  const fileOf = new Map(); admitted.forEach((c, i) => { if (!fileOf.has(c.path)) fileOf.set(c.path, []); fileOf.get(c.path).push(i); });
  const nbr = new Map();
  for (const [a, b] of index.edges) { if (!fileOf.has(a) || !fileOf.has(b)) continue; for (const [x, y] of [[a, b], [b, a]]) { if (!nbr.has(x)) nbr.set(x, new Set()); nbr.get(x).add(y); } }

  const headings = new Set(Object.entries(index.files).flatMap(([p, f]) => f.symbols.filter((s) => s.kind === "heading").map((s) => `${p}\0${s.line}`)));

  const bm25 = (q) => {
    const qt = [...new Set(tokens(q))];
    return docs.map((d, i) => {
      let s = 0;
      for (const t of qt) { const f = d.tf.get(t); if (!f) continue; const n = df.get(t); s += Math.log(1 + (N - n + 0.5) / (n + 0.5)) * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.len / avg)); }
      return [i, s];
    }).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  };
  const semantic = (q) => { const v = embedder.embed(q); return vecs.map((w, i) => [i, cosine(v, w)]).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]); };
  const graph = (q, lex, sem) => {
    const named = new Set((String(q).match(/[A-Za-z_$][\w$]*/g) || []));
    const out = new Map();
    // A definition, not a heading: any document can carry a heading with a
    // symbol's name. A few per file, so one file cannot fill the list.
    const perFile = new Map();
    admitted.forEach((c, i) => {
      if (!c.symbol || !named.has(c.symbol) || headings.has(`${c.path}\0${c.start_line}`)) return;
      const n = (perFile.get(c.path) ?? 0) + 1;
      perFile.set(c.path, n);
      if (n <= NAMED_PER_FILE) out.set(i, 2);
    });
    const seedFiles = [...new Set([...lex.slice(0, 3), ...sem.slice(0, 3)].map(([i]) => admitted[i].path))];
    const lexScore = new Map(lex);
    for (const f of seedFiles) for (const n of nbr.get(f) || []) for (const i of fileOf.get(n)) if (!out.has(i)) out.set(i, 1 + Math.min(0.99, (lexScore.get(i) || 0) / 100));
    return [...out.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  };

  // What the answer depends on besides the query. Equal basis, equal query and equal exclusions give equal bytes.
  const basis = {
    index_sha256: indexDigest(index), policy_sha256: index.policy_sha256, scope: index.scope, extractor: { ...index.extractor },
    embedder: { name: embedder.name, version: embedder.version, learned: !!embedder.learned }, retriever: { ...RETRIEVER },
  };
  return {
    commit: index.commit, excluded, size: admitted.length, embedder: { name: embedder.name, version: embedder.version, learned: !!embedder.learned },
    search(query, { commit, k = 5, modes = MODES, at: when = at ?? new Date().toISOString() } = {}) {
      if (commit !== index.commit) throw new Error("revision_mismatch");
      if (typeof query !== "string" || !query.trim() || query.length > 2000) throw new Error("bad_query");
      if (!modes.length || modes.some((m) => !MODES.includes(m))) throw new Error("bad_modes");
      const lex = bm25(query), sem = semantic(query);
      const lists = { lexical: lex, semantic: sem, graph: modes.includes("graph") ? graph(query, lex, sem) : [] };
      const fused = new Map();
      for (const m of modes) lists[m].slice(0, 50).forEach(([i], r) => { const e = fused.get(i) || { score: 0, ranks: {} }; e.score += 1 / (RRF_K + r + 1); e.ranks[m] = r + 1; fused.set(i, e); });
      const hits = [];
      for (const [i, e] of [...fused.entries()].sort((a, b) => b[1].score - a[1].score || a[0] - b[0])) {
        const c = admitted[i];
        // A revocation recorded, or a right that ended, after the retriever was built still applies.
        if (isHeldoutRecord(c, heldout) || revoked(c)) continue;
        const r = rights(refOf(c), "rag", when);
        if (!r || r.permitted !== true) continue;
        hits.push({ chunk_id: c.id, path: c.path, start_line: c.start_line, end_line: c.end_line, commit: c.commit, blob: c.blob, digest: c.digest, symbol: c.symbol, score: Number(e.score.toFixed(6)), ranks: e.ranks, text: c.text, ...(c.record_id ? { record_id: c.record_id, title: c.title, object_digest: c.ref, admission: c.admission } : {}) });
        if (hits.length >= k) break;
      }
      return { schema: SCHEMA, commit: index.commit, query, modes: [...modes], k, basis, revocation_checked: revoked !== notChecked, hits };
    },
  };
}

/**
 * Re-reads a hit's lines from a snapshot of its commit. Valid when the
 * snapshot is that commit, the file's blob matches, and the lines hash to
 * the cited digest.
 */
export function verifyCitation(hit, snapshot) {
  if (snapshot.commit !== hit.commit) return { ok: false, reason: "wrong_commit" };
  const text = snapshot.read(hit.path);
  if (text === undefined) return { ok: false, reason: "missing_file" };
  if (snapshot.blob(hit.path) !== hit.blob) return { ok: false, reason: "blob_mismatch" };
  const lines = text.split("\n");
  if (!Number.isInteger(hit.start_line) || !Number.isInteger(hit.end_line) || hit.start_line < 1 || hit.end_line > lines.length || hit.end_line < hit.start_line) return { ok: false, reason: "line_range" };
  if (sha256(lines.slice(hit.start_line - 1, hit.end_line).join("\n")) !== hit.digest) return { ok: false, reason: "digest_mismatch" };
  if (hit.text !== undefined && sha256(hit.text) !== hit.digest) return { ok: false, reason: "text_mismatch" };
  return { ok: true };
}

/**
 * Held-out evaluation. tasks: [{ id, query, expected: [{ path, line }] }].
 * A hit answers an expected location when it has the same path and its
 * lines contain that line.
 *   recall@k            tasks with at least one expected location in the top k
 *   location_recall@k   expected locations covered, over all tasks
 *   citation_accuracy   cited hits that verify against the snapshot
 *   citation_precision  cited hits that contain an expected location
 */
export function evaluate(retriever, tasks, { snapshot, k = 5, modes = MODES } = {}) {
  let found = 0, locs = 0, locsHit = 0, cited = 0, verified = 0, relevant = 0;
  const per = [];
  for (const t of tasks) {
    const res = retriever.search(t.query, { commit: retriever.commit, k, modes });
    const contains = (h, e) => h.path === e.path && e.line >= h.start_line && e.line <= h.end_line;
    const hitLocs = t.expected.filter((e) => res.hits.some((h) => contains(h, e))).length;
    locs += t.expected.length; locsHit += hitLocs;
    if (hitLocs) found++;
    for (const h of res.hits) { cited++; if (verifyCitation(h, snapshot).ok) verified++; if (t.expected.some((e) => contains(h, e))) relevant++; }
    const first = res.hits.findIndex((h) => t.expected.some((e) => contains(h, e)));
    per.push({ id: t.id, found: hitLocs > 0, first_rank: first < 0 ? null : first + 1 });
  }
  const r = (a, b) => (b ? Number((a / b).toFixed(4)) : null);
  return { k, modes: [...modes], tasks: tasks.length, recall_at_k: r(found, tasks.length), location_recall_at_k: r(locsHit, locs), citation_accuracy: r(verified, cited), citation_precision: r(relevant, cited), mrr: r(per.reduce((s, p) => s + (p.first_rank ? 1 / p.first_rank : 0), 0), tasks.length), per_task: per };
}
