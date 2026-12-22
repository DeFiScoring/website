/*
 * Identity crosswalk for the isolated internal engineering-intelligence system
 * (INT-022, #1090). Pure ESM: no network, no imports from worker/.
 *
 * Three identity kinds share one model: `resource` (a file, run, artifact),
 * `evidence` (a test result, coverage record, finding) and `knowledge` (an
 * admitted fact or note derived from evidence).
 *
 *   observation  — what one agent reported: its own id for the thing
 *                  (agent_id + agent_ref), the source (system + uri), the
 *                  source revision and the content digest.
 *   canonical    — one stable identity, minted deterministically from
 *                  (kind, source.system, source.uri). Revisions are kept on it.
 *   alias        — every other name that resolves to a canonical: agent refs,
 *                  and canonicals merged into it by a recorded decision.
 *   candidate    — a possible sameness that is NOT exact (same content at a
 *                  different uri, a caller's similarity hint, an agent ref that
 *                  now points elsewhere). Candidates stay `pending` until a
 *                  reviewer other than the proposer records a decision.
 *
 * Rules:
 *   - An exact duplicate replay (same agent ref, source, revision, digest) is a
 *     no-op: state and log are unchanged.
 *   - Nothing semantic merges without a decision. An ambiguous mapping (one
 *     alias that would point at two canonicals) stays pending and resolves to
 *     `pending`, never to a guess.
 *   - Everything is an append-only event log; state is a pure replay of it, so
 *     `replay(log)` reproduces the store byte for byte.
 */

export const CROSSWALK_VERSION = 'intel-crosswalk/1';
export const KINDS = Object.freeze(['resource', 'evidence', 'knowledge']);
export const DECISIONS = Object.freeze(['merge', 'distinct', 'alias']);
export const CANDIDATE_REASONS = Object.freeze(['same_content_other_source', 'similarity_hint', 'agent_ref_moved']);
export const INGEST_RESULTS = Object.freeze(['created', 'new_revision', 'alias_added', 'duplicate_replay', 'pending_candidate']);
export const REJECTIONS = Object.freeze([
  'invalid_kind', 'invalid_field', 'invalid_digest', 'invalid_time',
  'unknown_candidate', 'already_decided', 'reviewer_is_proposer', 'reviewer_not_authorized',
  'invalid_decision', 'kind_mismatch', 'merge_cycle', 'missing_reason',
]);

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const TEXT = (s, max = 512) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f]/.test(s);

/** Canonical JSON: sorted keys, no whitespace. */
export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
}

/* Small synchronous SHA-256 (FIPS 180-4) so ids are deterministic without crypto.subtle's async API. */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
export function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes); padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, (len * 8) >>> 0); view.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < padded.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('');
}

export const canonicalIdFor = (kind, system, uri) => `int:${kind}:${sha256Hex(canonicalJson({ kind, system, uri })).slice(0, 32)}`;
const aliasKey = (agentId, agentRef) => `agent:${agentId}/${agentRef}`;
const candidateIdFor = (c) => `cand:${sha256Hex(canonicalJson({ a: c.a, b: c.b, reason: c.reason, kind: c.kind, alias: c.alias ?? null })).slice(0, 24)}`;

// Alias keys join agent_id and agent_ref with "/", source keys join system and uri
// with "|". The first part must not contain the separator, or two different
// things would share one key and merge without a decision.
const unambiguousName = (name, separator) => typeof name === 'string' && !name.includes(separator);

/** Validate an observation; returns null or a rejection { code, field }. */
export function validateObservation(o) {
  if (!o || typeof o !== 'object') return { code: 'invalid_field', field: 'observation' };
  if (!KINDS.includes(o.kind)) return { code: 'invalid_kind', field: 'kind' };
  for (const f of ['agent_id', 'agent_ref']) if (!TEXT(o[f], 200)) return { code: 'invalid_field', field: f };
  if (!o.source || !TEXT(o.source.system, 100) || !TEXT(o.source.uri, 2048)) return { code: 'invalid_field', field: 'source' };
  if (!unambiguousName(o.agent_id, '/')) return { code: 'invalid_field', field: 'agent_id' };
  if (!unambiguousName(o.source.system, '|')) return { code: 'invalid_field', field: 'source' };
  if (!TEXT(o.source_revision, 200)) return { code: 'invalid_field', field: 'source_revision' };
  if (!DIGEST.test(o.content_digest || '')) return { code: 'invalid_digest', field: 'content_digest' };
  if (!ISO.test(o.observed_at || '') || Number.isNaN(Date.parse(o.observed_at))) return { code: 'invalid_time', field: 'observed_at' };
  if (o.similar_to != null && !(Array.isArray(o.similar_to) && o.similar_to.every((x) => TEXT(x, 200)))) return { code: 'invalid_field', field: 'similar_to' };
  return null;
}

/** An empty store. All mutation goes through `apply(store, event)`. */
export function createStore() {
  return { version: CROSSWALK_VERSION, log: [], canonicals: new Map(), aliases: new Map(), sources: new Map(), observations: new Set(), candidates: new Map(), merged_into: new Map() };
}

/** Follow merge decisions to the surviving canonical; returns [final, chain]. */
function follow(store, id) {
  const chain = [id];
  let cur = id;
  while (store.merged_into.has(cur)) { cur = store.merged_into.get(cur); if (chain.includes(cur)) break; chain.push(cur); }
  return [cur, chain];
}

/* Apply one event. This is the only writer; replay(log) calls it too. */
function apply(store, ev) {
  store.log.push(ev);
  switch (ev.type) {
    case 'canonical_created':
      store.canonicals.set(ev.canonical_id, { canonical_id: ev.canonical_id, kind: ev.kind, source: ev.source, revisions: [], created_at: ev.at });
      store.sources.set(`${ev.kind}|${ev.source.system}|${ev.source.uri}`, ev.canonical_id);
      break;
    case 'revision_recorded':
      store.canonicals.get(ev.canonical_id).revisions.push({ source_revision: ev.source_revision, content_digest: ev.content_digest, agent_id: ev.agent_id, observed_at: ev.at });
      break;
    case 'alias_added':
      store.aliases.set(ev.alias, [...(store.aliases.get(ev.alias) || []), ev.canonical_id]);
      break;
    case 'observation_seen':
      store.observations.add(ev.key);
      break;
    case 'candidate_opened':
      store.candidates.set(ev.candidate_id, { candidate_id: ev.candidate_id, kind: ev.kind, a: ev.a, b: ev.b, reason: ev.reason, alias: ev.alias ?? null, proposed_by: ev.proposed_by, opened_at: ev.at, status: 'pending', decision: null });
      break;
    case 'decision_recorded': {
      const c = store.candidates.get(ev.candidate_id);
      c.status = 'decided';
      c.decision = { decision: ev.decision, reviewer: ev.reviewer, reason: ev.reason, at: ev.at, survivor: ev.survivor ?? null };
      if (ev.decision === 'merge') store.merged_into.set(ev.merged, ev.into);
      if (ev.decision === 'alias') store.aliases.set(ev.alias, [ev.survivor]);
      break;
    }
    default:
      throw new Error(`unknown crosswalk event ${ev.type}`);
  }
}

function openCandidate(store, { kind, a, b, reason, proposed_by, at, alias = null }, out) {
  const [x, y] = [a, b].sort();
  const id = candidateIdFor({ a: x, b: y, reason, kind, alias });
  if (store.candidates.has(id)) return id; // the same pending question is asked once
  apply(store, { type: 'candidate_opened', candidate_id: id, kind, a: x, b: y, reason, alias, proposed_by, at });
  out.push(id);
  return id;
}

/**
 * Ingest one observation. Returns { ok, result, canonical_id, candidates } or
 * { ok:false, rejection }. Never merges anything that is not exact.
 */
export function ingest(store, o) {
  const bad = validateObservation(o);
  if (bad) return { ok: false, rejection: bad };
  const exactKey = canonicalJson({ k: o.kind, a: o.agent_id, r: o.agent_ref, s: o.source.system, u: o.source.uri, v: o.source_revision, d: o.content_digest });
  const srcKey = `${o.kind}|${o.source.system}|${o.source.uri}`;
  if (store.observations.has(exactKey)) {
    const [cid] = follow(store, store.sources.get(srcKey));
    return { ok: true, result: 'duplicate_replay', canonical_id: cid, candidates: [] };
  }
  const opened = [];
  let result;
  let canonical = store.sources.get(srcKey);
  if (!canonical) {
    canonical = canonicalIdFor(o.kind, o.source.system, o.source.uri);
    apply(store, { type: 'canonical_created', canonical_id: canonical, kind: o.kind, source: { system: o.source.system, uri: o.source.uri }, at: o.observed_at });
    result = 'created';
  }
  const c = store.canonicals.get(canonical);
  if (!c.revisions.some((r) => r.source_revision === o.source_revision && r.content_digest === o.content_digest)) {
    apply(store, { type: 'revision_recorded', canonical_id: canonical, source_revision: o.source_revision, content_digest: o.content_digest, agent_id: o.agent_id, at: o.observed_at });
    result ??= 'new_revision';
  }
  // The agent's own name for the thing.
  const alias = aliasKey(o.agent_id, o.agent_ref);
  const mapped = store.aliases.get(alias) || [];
  if (!mapped.length) {
    apply(store, { type: 'alias_added', alias, canonical_id: canonical, at: o.observed_at });
    result ??= 'alias_added';
  } else if (!mapped.some((m) => follow(store, m)[0] === follow(store, canonical)[0])) {
    // The same agent ref now names a different source: ambiguous, never moved.
    apply(store, { type: 'alias_added', alias, canonical_id: canonical, at: o.observed_at });
    openCandidate(store, { kind: o.kind, a: mapped[0], b: canonical, reason: 'agent_ref_moved', alias, proposed_by: o.agent_id, at: o.observed_at }, opened);
  }
  // Same content under another source of the same kind: a candidate, not a merge.
  for (const other of store.canonicals.values()) {
    if (other.canonical_id === canonical || other.kind !== o.kind) continue;
    if (other.revisions.some((r) => r.content_digest === o.content_digest) && follow(store, other.canonical_id)[0] !== follow(store, canonical)[0]) {
      openCandidate(store, { kind: o.kind, a: other.canonical_id, b: canonical, reason: 'same_content_other_source', proposed_by: o.agent_id, at: o.observed_at }, opened);
    }
  }
  // Caller-supplied similarity hints (for example an embedding match): candidates only.
  for (const hint of o.similar_to || []) {
    const target = store.canonicals.has(hint) ? hint : null;
    if (target && store.canonicals.get(target).kind === o.kind && follow(store, target)[0] !== follow(store, canonical)[0]) {
      openCandidate(store, { kind: o.kind, a: target, b: canonical, reason: 'similarity_hint', proposed_by: o.agent_id, at: o.observed_at }, opened);
    }
  }
  apply(store, { type: 'observation_seen', key: exactKey, at: o.observed_at });
  return { ok: true, result: opened.length ? 'pending_candidate' : (result ?? 'duplicate_replay'), canonical_id: follow(store, canonical)[0], candidates: opened };
}

/**
 * Record a reviewer's decision on a pending candidate.
 * `authorize(reviewer)` is injected (INT-026 owns reviewer roles) and must return true.
 * merge: `survivor` (a or b) stays canonical; the other resolves to it and is kept as an alias.
 * alias: candidate side `alias` (an agent alias key) is pinned to `survivor`.
 * distinct: nothing moves; the question is closed.
 */
export function decide(store, { candidate_id, decision, reviewer, reason, at, survivor = null, alias = null }, { authorize = () => false } = {}) {
  const c = store.candidates.get(candidate_id);
  if (!c) return { ok: false, rejection: { code: 'unknown_candidate' } };
  if (c.status !== 'pending') return { ok: false, rejection: { code: 'already_decided' } };
  if (!DECISIONS.includes(decision)) return { ok: false, rejection: { code: 'invalid_decision' } };
  if (!TEXT(reviewer, 200) || !authorize(reviewer)) return { ok: false, rejection: { code: 'reviewer_not_authorized' } };
  if (reviewer === c.proposed_by) return { ok: false, rejection: { code: 'reviewer_is_proposer' } };
  if (!TEXT(reason, 1000)) return { ok: false, rejection: { code: 'missing_reason' } };
  if (!ISO.test(at || '')) return { ok: false, rejection: { code: 'invalid_time' } };
  const ev = { type: 'decision_recorded', candidate_id, decision, reviewer, reason, at };
  if (decision === 'merge') {
    if (![c.a, c.b].includes(survivor)) return { ok: false, rejection: { code: 'invalid_decision', field: 'survivor' } };
    const merged = survivor === c.a ? c.b : c.a;
    const ka = store.canonicals.get(survivor)?.kind; const kb = store.canonicals.get(merged)?.kind;
    if (!ka || ka !== kb) return { ok: false, rejection: { code: 'kind_mismatch' } };
    // Merge the current finals so the merge graph stays a forest: no cycles, no overwritten edges.
    const into = follow(store, survivor)[0]; const from = follow(store, merged)[0];
    if (into === from) return { ok: false, rejection: { code: 'merge_cycle' } };
    Object.assign(ev, { survivor, merged: from, into });
  } else if (decision === 'alias') {
    // Without an alias of its own, a candidate can only pin a name that already means one of its two sides.
    if (!c.alias && !(store.aliases.get(alias) || []).some((id) => [c.a, c.b].some((side) => follow(store, side)[0] === follow(store, id)[0]))) return { ok: false, rejection: { code: 'invalid_decision', field: 'alias' } };
    if (![c.a, c.b].includes(survivor) || !alias || (c.alias && alias !== c.alias) || !store.aliases.has(alias)) return { ok: false, rejection: { code: 'invalid_decision', field: 'alias' } };
    Object.assign(ev, { survivor, alias });
  }
  apply(store, ev);
  return { ok: true, candidate_id, decision };
}

/**
 * Resolve any name: a canonical id, an agent alias (`{agent_id, agent_ref}`),
 * or a source `{kind, system, uri}`. Returns
 *   { status: 'resolved', canonical_id, chain }
 *   { status: 'pending', candidates, options }   — ambiguous, never guessed
 *   { status: 'unknown' }
 */
export function resolve(store, ref) {
  let ids = [];
  if (ref && typeof ref === 'object' && (ref.agent_id ? !unambiguousName(ref.agent_id, '/') : !unambiguousName(ref.system, '|'))) return { status: 'unknown' };
  if (typeof ref === 'string') ids = store.canonicals.has(ref) ? [ref] : [];
  else if (ref && ref.agent_id) ids = store.aliases.get(aliasKey(ref.agent_id, ref.agent_ref)) || [];
  else if (ref && ref.kind) { const id = store.sources.get(`${ref.kind}|${ref.system}|${ref.uri}`); ids = id ? [id] : []; }
  if (!ids.length) return { status: 'unknown' };
  const finals = [...new Set(ids.map((id) => follow(store, id)[0]))];
  const key = ref && ref.agent_id ? aliasKey(ref.agent_id, ref.agent_ref) : null;
  const open = key ? [...store.candidates.values()].filter((c) => c.status === 'pending' && c.alias === key) : [];
  if (finals.length > 1 || open.length) return { status: 'pending', candidates: open.map((c) => c.candidate_id).sort(), options: finals.sort() };
  return { status: 'resolved', canonical_id: finals[0], chain: follow(store, ids[0])[1] };
}

/** Every name that resolves to `canonicalId` (itself, merged canonicals, agent aliases). */
export function namesOf(store, canonicalId) {
  const [target] = follow(store, canonicalId);
  const ids = [...store.canonicals.keys()].filter((id) => follow(store, id)[0] === target).sort();
  // An alias belongs to the target only when every canonical it names resolves there (ambiguous aliases are excluded).
  const aliases = [...store.aliases.entries()].filter(([, v]) => v.every((id) => follow(store, id)[0] === target)).map(([k]) => k).sort();
  return { canonical_id: target, canonical_ids: ids, aliases };
}

export const pending = (store) => [...store.candidates.values()].filter((c) => c.status === 'pending').map((c) => ({ ...c })).sort((x, y) => x.candidate_id.localeCompare(y.candidate_id));
export const decisions = (store) => [...store.candidates.values()].filter((c) => c.decision).map((c) => ({ candidate_id: c.candidate_id, ...c.decision })).sort((x, y) => x.at.localeCompare(y.at) || x.candidate_id.localeCompare(y.candidate_id));

/** Rebuild a store from an event log. Deterministic: replay(s.log) equals s. */
export function replay(log) {
  const s = createStore();
  for (const ev of log) apply(s, structuredClone(ev));
  return s;
}

/** A canonical, comparable snapshot of the store (for tests and export to INT-021). */
export function snapshot(store) {
  return canonicalJson({
    version: store.version,
    canonicals: [...store.canonicals.values()].sort((a, b) => a.canonical_id.localeCompare(b.canonical_id)),
    aliases: [...store.aliases.entries()].sort(([a], [b]) => a.localeCompare(b)),
    merged_into: [...store.merged_into.entries()].sort(([a], [b]) => a.localeCompare(b)),
    candidates: [...store.candidates.values()].sort((a, b) => a.candidate_id.localeCompare(b.candidate_id)),
    observations: store.observations.size,
  });
}
