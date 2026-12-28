/* INT-022 (#1090): identity crosswalk for the internal engineering-intelligence system.
 *
 * Unit, regression and adversarial checks for tools/intel/lib/crosswalk.js and
 * its contract tools/intel/contracts/crosswalk.v1.json. Synthetic fixtures only:
 * every agent, uri and digest below is invented for this test.
 *
 *   node test/intel-crosswalk.mjs
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import {
  CROSSWALK_VERSION, KINDS, DECISIONS, CANDIDATE_REASONS, INGEST_RESULTS, REJECTIONS,
  canonicalJson, sha256Hex, canonicalIdFor, validateObservation, createStore, ingest, decide,
  resolve, namesOf, pending, decisions, replay, unsupportedMerges, snapshot,
} from '../tools/intel/lib/crosswalk.js';

let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const dg = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const T = (n) => `2026-12-19T10:${String(n).padStart(2, '0')}:00Z`;
const obs = (over = {}) => ({
  kind: 'resource', agent_id: 'collector-a', agent_ref: 'file-1',
  source: { system: 'git', uri: 'repo://synthetic/src/a.js' },
  source_revision: 'rev-1', content_digest: dg('a-v1'), observed_at: T(0), ...over,
});
const allow = { authorize: (r) => ['reviewer-1', 'reviewer-2', 'collector-a'].includes(r) };

// ── SHA-256 and ids ───────────────────────────────────────────────────────────
for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'x'.repeat(1000), 'é✓ unicode']) {
  check(`sha256Hex matches node:crypto (len ${s.length})`, sha256Hex(s) === createHash('sha256').update(s).digest('hex'));
}
check('canonicalJson sorts keys', canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }) === '{"a":[2,{"c":2,"d":1}],"b":1}');
const idA = canonicalIdFor('resource', 'git', 'repo://synthetic/src/a.js');
check('canonical id shape', /^int:resource:[0-9a-f]{32}$/.test(idA), idA);
check('canonical id deterministic', idA === canonicalIdFor('resource', 'git', 'repo://synthetic/src/a.js'));
check('canonical id separates kinds', idA !== canonicalIdFor('evidence', 'git', 'repo://synthetic/src/a.js'));
check('canonical id has no field-joining collision', canonicalIdFor('resource', 'a|b', 'c') !== canonicalIdFor('resource', 'a', 'b|c'));

// ── Contract agrees with the module ──────────────────────────────────────────
const contract = JSON.parse(fs.readFileSync(new URL('../tools/intel/contracts/crosswalk.v1.json', import.meta.url), 'utf8'));
check('contract version', contract.version === CROSSWALK_VERSION);
check('contract kinds', canonicalJson(contract.kinds) === canonicalJson(KINDS));
check('contract decisions', canonicalJson(contract.decisions) === canonicalJson(DECISIONS));
check('contract candidate reasons', canonicalJson(contract.candidate_reasons) === canonicalJson(CANDIDATE_REASONS));
check('contract ingest results', canonicalJson(contract.ingest_results) === canonicalJson(INGEST_RESULTS));
check('contract rejections', canonicalJson(contract.rejections) === canonicalJson(REJECTIONS));
check('contract proposes D1 tables without migrating', Array.isArray(contract.proposed_d1_tables) && contract.proposed_d1_tables.length >= 4 && contract.migration_owner === '#1087');
check('contract has no secrets or live bindings', !/sk_live|api[_-]?key|password|database_id/i.test(JSON.stringify(contract)));

// ── Validation (negative) ────────────────────────────────────────────────────
const bad = [
  ['null observation', null, 'invalid_field'],
  ['unknown kind', obs({ kind: 'person' }), 'invalid_kind'],
  ['empty agent', obs({ agent_id: '' }), 'invalid_field'],
  ['control char in ref', obs({ agent_ref: 'a\nb' }), 'invalid_field'],
  ['missing source', obs({ source: undefined }), 'invalid_field'],
  ['oversized uri', obs({ source: { system: 'git', uri: 'u'.repeat(2049) } }), 'invalid_field'],
  ['missing revision', obs({ source_revision: undefined }), 'invalid_field'],
  ['bare hex digest', obs({ content_digest: 'a'.repeat(64) }), 'invalid_digest'],
  ['uppercase digest', obs({ content_digest: `sha256:${'A'.repeat(64)}` }), 'invalid_digest'],
  ['non-UTC time', obs({ observed_at: '2026-12-19T10:00:00+01:00' }), 'invalid_time'],
  ['impossible date', obs({ observed_at: '2026-13-40T10:00:00Z' }), 'invalid_time'],
  ['similar_to not array', obs({ similar_to: 'int:resource:x' }), 'invalid_field'],
];
for (const [name, o, code] of bad) {
  const s = createStore();
  const r = ingest(s, o);
  check(`rejects ${name}`, !r.ok && r.rejection.code === code && s.log.length === 0, JSON.stringify(r));
}
check('valid observation passes', validateObservation(obs()) === null);

// ── Create, exact duplicate replay is idempotent ─────────────────────────────
{
  const s = createStore();
  const r1 = ingest(s, obs());
  check('first observation creates canonical', r1.ok && r1.result === 'created' && r1.canonical_id === idA);
  const before = snapshot(s); const logLen = s.log.length;
  const r2 = ingest(s, obs());
  check('exact replay → duplicate_replay', r2.ok && r2.result === 'duplicate_replay' && r2.canonical_id === idA);
  check('exact replay leaves log unchanged', s.log.length === logLen);
  check('exact replay leaves state unchanged', snapshot(s) === before);
  const r3 = ingest(s, obs({ observed_at: T(5) }));
  check('replay at a later time is still a duplicate', r3.result === 'duplicate_replay' && s.log.length === logLen);
  for (let i = 0; i < 50; i++) ingest(s, obs());
  check('50 more replays change nothing', snapshot(s) === before && s.log.length === logLen);
}

// ── New revision, second agent alias ─────────────────────────────────────────
{
  const s = createStore();
  ingest(s, obs());
  const r = ingest(s, obs({ source_revision: 'rev-2', content_digest: dg('a-v2'), observed_at: T(1) }));
  check('new revision on same source', r.result === 'new_revision' && r.canonical_id === idA && s.canonicals.get(idA).revisions.length === 2);
  const r2 = ingest(s, obs({ agent_id: 'collector-b', agent_ref: 'B-77', observed_at: T(2) }));
  check('other agent naming same source → alias_added', r2.result === 'alias_added' && r2.canonical_id === idA);
  check('both agent refs resolve', resolve(s, { agent_id: 'collector-a', agent_ref: 'file-1' }).canonical_id === idA && resolve(s, { agent_id: 'collector-b', agent_ref: 'B-77' }).canonical_id === idA);
  check('source ref resolves', resolve(s, { kind: 'resource', system: 'git', uri: 'repo://synthetic/src/a.js' }).canonical_id === idA);
  check('unknown ref', resolve(s, { agent_id: 'nobody', agent_ref: 'x' }).status === 'unknown' && resolve(s, 'int:resource:0').status === 'unknown');
  check('no candidates opened', pending(s).length === 0);
}

// ── Same content at another uri: candidate only, never merged ────────────────
let sameContent;
{
  const s = createStore();
  ingest(s, obs());
  const r = ingest(s, obs({ agent_ref: 'file-2', source: { system: 'git', uri: 'repo://synthetic/src/copy-of-a.js' }, observed_at: T(1) }));
  const idB = canonicalIdFor('resource', 'git', 'repo://synthetic/src/copy-of-a.js');
  check('same digest elsewhere → pending_candidate', r.result === 'pending_candidate' && r.candidates.length === 1 && r.canonical_id === idB);
  check('candidate reason', pending(s)[0].reason === 'same_content_other_source');
  check('not merged: both resolve to themselves', resolve(s, idA).canonical_id === idA && resolve(s, idB).canonical_id === idB);
  const evid = ingest(s, obs({ kind: 'evidence', agent_ref: 'ev-1', source: { system: 'ci', uri: 'run://synthetic/1' }, observed_at: T(2) }));
  check('same digest of another kind opens no candidate', evid.ok && evid.candidates.length === 0);
  const again = ingest(s, obs({ agent_ref: 'file-2b', source: { system: 'git', uri: 'repo://synthetic/src/copy-of-a.js' }, observed_at: T(3) }));
  check('same question is not reopened', again.candidates.length === 0 && pending(s).length === 1);
  sameContent = { s, idB, cid: r.candidates[0] };
}

// ── Ambiguous mapping: an agent ref that moves stays pending ─────────────────
{
  const s = createStore();
  ingest(s, obs());
  const moved = obs({ source: { system: 'git', uri: 'repo://synthetic/src/renamed.js' }, content_digest: dg('renamed'), observed_at: T(1) });
  const r = ingest(s, moved);
  const idR = canonicalIdFor('resource', 'git', 'repo://synthetic/src/renamed.js');
  check('agent ref reused for another source → pending_candidate', r.result === 'pending_candidate' && pending(s)[0].reason === 'agent_ref_moved');
  const res = resolve(s, { agent_id: 'collector-a', agent_ref: 'file-1' });
  check('ambiguous alias resolves to pending, not a guess', res.status === 'pending' && res.options.length === 2 && res.options.includes(idA) && res.options.includes(idR));
  check('ambiguous alias excluded from namesOf', !namesOf(s, idA).aliases.includes('agent:collector-a/file-1') && !namesOf(s, idR).aliases.includes('agent:collector-a/file-1'));
  const logLen = s.log.length;
  check('replaying the moved observation is idempotent', ingest(s, moved).result === 'duplicate_replay' && s.log.length === logLen);
  check('source refs still resolve exactly', resolve(s, idA).status === 'resolved' && resolve(s, idR).status === 'resolved');

  // decide: alias pins the ref; other refs untouched
  const cid = r.candidates[0];
  check('alias decision must name the candidate alias', !decide(s, { candidate_id: cid, decision: 'alias', reviewer: 'reviewer-1', reason: 'renamed', at: T(9), survivor: idR, alias: 'agent:collector-a/other' }, allow).ok);
  const d = decide(s, { candidate_id: cid, decision: 'alias', reviewer: 'reviewer-1', reason: 'file renamed upstream', at: T(9), survivor: idR, alias: 'agent:collector-a/file-1' }, allow);
  check('alias decision recorded', d.ok);
  const after = resolve(s, { agent_id: 'collector-a', agent_ref: 'file-1' });
  check('after alias decision the ref resolves to the survivor', after.status === 'resolved' && after.canonical_id === idR);
  check('canonicals stay distinct after alias decision', resolve(s, idA).canonical_id === idA);
}

// ── Decision rules (negative / adversarial) ──────────────────────────────────
{
  const { s, idB, cid } = sameContent;
  const base = { candidate_id: cid, decision: 'merge', reviewer: 'reviewer-1', reason: 'verified copy', at: T(10), survivor: idA };
  const logLen = s.log.length;
  check('default authorize denies', decide(s, base).rejection?.code === 'reviewer_not_authorized');
  check('unauthorized reviewer refused', decide(s, { ...base, reviewer: 'stranger' }, allow).rejection?.code === 'reviewer_not_authorized');
  check('proposer cannot decide own candidate', decide(s, { ...base, reviewer: 'collector-a' }, allow).rejection?.code === 'reviewer_is_proposer');
  check('reason required', decide(s, { ...base, reason: '' }, allow).rejection?.code === 'missing_reason');
  check('time required', decide(s, { ...base, at: 'yesterday' }, allow).rejection?.code === 'invalid_time');
  check('unknown decision', decide(s, { ...base, decision: 'delete' }, allow).rejection?.code === 'invalid_decision');
  check('survivor must be a side', decide(s, { ...base, survivor: 'int:resource:other' }, allow).rejection?.code === 'invalid_decision');
  check('unknown candidate', decide(s, { ...base, candidate_id: 'cand:nope' }, allow).rejection?.code === 'unknown_candidate');
  check('refused decisions write nothing', s.log.length === logLen && pending(s).length === 1);

  const ok = decide(s, base, allow);
  check('authorized merge recorded', ok.ok);
  check('merged id resolves to survivor with chain', (() => { const r = resolve(s, idB); return r.status === 'resolved' && r.canonical_id === idA && r.chain.join() === [idB, idA].join(); })());
  check('agent ref of merged side follows the merge', resolve(s, { agent_id: 'collector-a', agent_ref: 'file-2' }).canonical_id === idA);
  check('namesOf lists merged canonical and aliases', (() => { const n = namesOf(s, idB); return n.canonical_id === idA && n.canonical_ids.includes(idB) && n.aliases.includes('agent:collector-a/file-2') && n.aliases.includes('agent:collector-a/file-1'); })());
  check('second decision refused (append-only)', decide(s, { ...base, decision: 'distinct' }, allow).rejection?.code === 'already_decided');
  check('decisions() records reviewer and reason', decisions(s).length === 1 && decisions(s)[0].reviewer === 'reviewer-1' && decisions(s)[0].reason === 'verified copy');
  check('ingest after merge reports survivor', ingest(s, obs({ agent_ref: 'file-2', source: { system: 'git', uri: 'repo://synthetic/src/copy-of-a.js' }, observed_at: T(11) })).canonical_id === idA);
}

// ── Kind mismatch and merge cycle via similarity hints ───────────────────────
{
  const s = createStore();
  ingest(s, obs());
  const idE = ingest(s, obs({ kind: 'evidence', agent_ref: 'ev-1', source: { system: 'ci', uri: 'run://synthetic/9' }, content_digest: dg('ev'), observed_at: T(1) })).canonical_id;
  const cross = ingest(s, obs({ kind: 'evidence', agent_ref: 'ev-2', source: { system: 'ci', uri: 'run://synthetic/10' }, content_digest: dg('ev2'), similar_to: [idA], observed_at: T(2) }));
  check('similarity hint to another kind is ignored', cross.candidates.length === 0);
  const unknownHint = ingest(s, obs({ agent_ref: 'r3', source: { system: 'git', uri: 'repo://synthetic/c.js' }, content_digest: dg('c'), similar_to: ['int:resource:doesnotexist'], observed_at: T(3) }));
  check('hint to unknown canonical is ignored', unknownHint.ok && unknownHint.candidates.length === 0);
  const idC = unknownHint.canonical_id;
  const h = ingest(s, obs({ agent_ref: 'r4', source: { system: 'git', uri: 'repo://synthetic/d.js' }, content_digest: dg('d'), similar_to: [idA, idC], observed_at: T(4) }));
  const idD = h.canonical_id;
  check('similarity hints open candidates', h.result === 'pending_candidate' && h.candidates.length === 2 && pending(s).every((c) => c.reason === 'similarity_hint'));
  const [cAD, cCD] = [...h.candidates].sort((x, y) => (s.candidates.get(x).a === idA || s.candidates.get(x).b === idA ? -1 : 1));
  check('merge D into A', decide(s, { candidate_id: cAD, decision: 'merge', reviewer: 'reviewer-1', reason: 'same module', at: T(10), survivor: idA }, allow).ok);
  check('merge C into D (lands on final A)', decide(s, { candidate_id: cCD, decision: 'merge', reviewer: 'reviewer-2', reason: 'same module', at: T(11), survivor: idD }, allow).ok);
  check('C resolves through D to A', resolve(s, idC).canonical_id === idA);
  check('merge graph is acyclic (each id resolves)', [...s.canonicals.keys()].every((id) => resolve(s, id).status === 'resolved'));
  // a fresh hint between two ids that already share a final opens nothing
  const none = ingest(s, obs({ agent_ref: 'r4b', source: { system: 'git', uri: 'repo://synthetic/d.js' }, content_digest: dg('d2'), similar_to: [idC], observed_at: T(12) }));
  check('hint between already-merged ids opens nothing', none.candidates.length === 0);
  check('evidence canonical untouched', resolve(s, idE).canonical_id === idE);

  // Kind mismatch: forge a candidate across kinds through the log, then try to merge.
  const forged = replay([...s.log, { type: 'candidate_opened', candidate_id: 'cand:forged', kind: 'resource', a: idE, b: idA, reason: 'similarity_hint', alias: null, proposed_by: 'collector-z', at: T(13) }]);
  check('merge across kinds refused', decide(forged, { candidate_id: 'cand:forged', decision: 'merge', reviewer: 'reviewer-1', reason: 'x', at: T(14), survivor: idA }, allow).rejection?.code === 'kind_mismatch');
  const forged2 = replay([...s.log, { type: 'candidate_opened', candidate_id: 'cand:loop', kind: 'resource', a: idC, b: idA, reason: 'similarity_hint', alias: null, proposed_by: 'collector-z', at: T(13) }]);
  check('merge of ids that already share a final refused as cycle', decide(forged2, { candidate_id: 'cand:loop', decision: 'merge', reviewer: 'reviewer-1', reason: 'x', at: T(14), survivor: idC }, allow).rejection?.code === 'merge_cycle');
  check('distinct decision closes question without moving anything', (() => {
    const t = createStore(); ingest(t, obs()); const r = ingest(t, obs({ agent_ref: 'z', source: { system: 'git', uri: 'repo://synthetic/z.js' }, observed_at: T(1) }));
    const d = decide(t, { candidate_id: r.candidates[0], decision: 'distinct', reviewer: 'reviewer-2', reason: 'vendored copy, track separately', at: T(2) }, allow);
    return d.ok && pending(t).length === 0 && resolve(t, r.canonical_id).canonical_id === r.canonical_id && t.merged_into.size === 0;
  })());

  // ── Replay determinism ────────────────────────────────────────────────────
  check('replay(log) reproduces snapshot', snapshot(replay(s.log)) === snapshot(s));
  check('replay does not alias the source log', (() => { const r = replay(s.log); r.log[0].kind = 'tampered'; return s.log[0].kind !== 'tampered'; })());
  check('unknown event type rejected on replay', (() => { try { replay([{ type: 'drop_table' }]); return false; } catch { return true; } })());
}

// ── Reviewed split of a live merge (#1166) ────────────────────────────────────
{
  const s = createStore();
  ingest(s, obs());
  const copy = obs({ agent_ref: 'copy', source: { system: 'git', uri: 'repo://synthetic/src/split-copy.js' }, observed_at: T(1) });
  const b = ingest(s, copy);
  const candidate_id = b.candidates[0];
  const merge = { candidate_id, decision: 'merge', reviewer: 'reviewer-1', reason: 'same item', at: T(2), survivor: idA };
  const split = { candidate_id, decision: 'split', reviewer: 'reviewer-2', reason: 'reviewed distinct sources', at: T(6), evidence: [dg('what showed the merge to be wrong')] };
  const alias = (agent_ref) => ({ agent_id: 'collector-a', agent_ref });
  const equivalentReviewer = { authorize: (id) => allow.authorize(id.trim().toLowerCase()) };
  const before = s.log.length;
  check('split of an unmerged pair is refused', decide(s, split, allow).rejection?.code === 'merge_not_active' && s.log.length === before);
  check('split fixture: both ids were merged by review', decide(s, merge, allow).ok && resolve(s, b.canonical_id).canonical_id === idA);
  check('split without authorization is refused', decide(s, split).rejection?.code === 'reviewer_not_authorized');
  check('split by the original proposer is refused', decide(s, { ...split, reviewer: ' COLLECTOR-A ' }, equivalentReviewer).rejection?.code === 'reviewer_is_proposer');
  check('a split by either of them under a second name is refused', decide(s, { ...split, reviewer: 'agent:collector-a' }, { authorize: () => true }).rejection?.code === 'reviewer_is_proposer' && decide(s, { ...split, reviewer: 'reviewer-1@v2' }, { authorize: () => true }).rejection?.code === 'reviewer_is_merge_reviewer');
  check('split by the original merge reviewer is refused', decide(s, { ...split, reviewer: ' REVIEWER-1 ' }, equivalentReviewer).rejection?.code === 'reviewer_is_merge_reviewer');
  check('split needs a reason and a valid UTC time at or after the merge', decide(s, { ...split, reason: ' ' }, allow).rejection?.code === 'missing_reason'
    && decide(s, { ...split, at: '2026-02-30T12:00:00Z' }, allow).rejection?.code === 'invalid_time'
    && decide(s, { ...split, at: T(1) }, allow).rejection?.code === 'invalid_time');

  // A new alias on the merged side has one source. An existing alias seen on both sides has two.
  ingest(s, { ...copy, agent_ref: 'copy-new', observed_at: T(3) });
  ingest(s, { ...copy, agent_ref: 'file-1', observed_at: T(4) });
  check('an alias observed on both sides still resolves to the merged group before the split', resolve(s, alias('file-1')).canonical_id === idA);
  const prefix = structuredClone(s.log);
  const result = decide(s, split, allow);
  check('reviewed split appends a split event and preserves the full merge history', result.ok
    && s.log[prefix.length].type === 'split_recorded' && canonicalJson(s.log.slice(0, prefix.length)) === canonicalJson(prefix)
    && decisions(s).map((d) => d.decision).join() === 'merge,split');
  check('the split restores canonical and source resolution', resolve(s, idA).canonical_id === idA
    && resolve(s, b.canonical_id).canonical_id === b.canonical_id
    && resolve(s, { kind: 'resource', ...copy.source }).canonical_id === b.canonical_id);
  check('aliases observed only on the merged side return to that side', ['copy', 'copy-new'].every((name) => resolve(s, alias(name)).canonical_id === b.canonical_id));
  const ambiguous = resolve(s, alias('file-1'));
  check('a two-source alias is pending with a reviewable candidate', ambiguous.status === 'pending' && ambiguous.candidates.length === 1
    && ambiguous.options.includes(idA) && ambiguous.options.includes(b.canonical_id));
  check('split re-check list includes both groups and the pending alias', result.recheck.canonical_ids.join() === [idA, b.canonical_id].sort().join()
    && result.recheck.aliases.includes('agent:collector-a/copy-new') && result.recheck.pending_aliases.join() === 'agent:collector-a/file-1');
  const splitLength = s.log.length;
  check('a second split is refused without writing', decide(s, split, allow).rejection?.code === 'already_split' && s.log.length === splitLength);
  check('split and ambiguous alias survive replay of the JSON log', snapshot(replay(JSON.parse(JSON.stringify(s.log)))) === snapshot(s)
    && resolve(replay(s.log), alias('file-1')).status === 'pending');
  check('an independent alias review can attribute a split ambiguity', decide(s, {
    candidate_id: ambiguous.candidates[0], decision: 'alias', reviewer: 'reviewer-1', reason: 'confirmed source', at: T(7),
    survivor: idA, alias: 'agent:collector-a/file-1',
  }, allow).ok && resolve(s, alias('file-1')).canonical_id === idA);

  const repeat = ingest(s, { ...copy, source_revision: 'r2', observed_at: T(8) });
  const fresh = repeat.candidates.find((id) => pending(s).some((c) => c.candidate_id === id && c.reason === 'same_content_other_source'));
  check('new evidence after a split opens a fresh deterministic merge candidate', fresh && fresh !== candidate_id);
  check('a reviewed re-merge works and the historical split cannot undo the new merge',
    decide(s, { ...merge, candidate_id: fresh, at: T(9) }, allow).ok && resolve(s, b.canonical_id).canonical_id === idA
    && decide(s, { ...split, at: T(10) }, allow).rejection?.code === 'already_split');
  check('split followed by a re-merge replays identically', snapshot(replay(s.log)) === snapshot(s));
  check('the new merge can be split by a new review',
    decide(s, { ...split, candidate_id: fresh, at: T(10) }, allow).ok && resolve(s, b.canonical_id).canonical_id === b.canonical_id
    && decisions(s).filter((d) => d.decision === 'split').length === 2);
}

{
  const s = createStore();
  ingest(s, obs());
  const add = (name, hour) => ingest(s, obs({ agent_ref: name, source: { system: 'git', uri: `repo://synthetic/${name}` }, observed_at: T(hour) }));
  const b = add('nested-b', 1), c = add('nested-c', 3);
  const review = (candidate_id, survivor, at) => decide(s, { candidate_id, decision: 'merge', survivor,
    reviewer: 'reviewer-1', reason: 'synthetic merge', at }, allow);
  const first = b.candidates[0];
  review(first, idA, T(4));
  const next = pending(s).find((p) => [p.a, p.b].includes(c.canonical_id) && [p.a, p.b].includes(idA));
  review(next.candidate_id, c.canonical_id, T(5));
  const split = decide(s, { candidate_id: first, decision: 'split', reviewer: 'reviewer-2', reason: 'separate B', at: T(6), evidence: [dg('what showed the merge to be wrong')] }, allow);
  check('splitting a nested edge preserves the unrelated live merge', split.ok && resolve(s, b.canonical_id).canonical_id === b.canonical_id
    && resolve(s, idA).canonical_id === c.canonical_id && split.recheck.canonical_ids.length === 3);
}

// ── A merge cannot undo a `distinct` decision through a third item (regression) ─
{
  const mk = () => {
    const s = createStore();
    const id = Object.fromEntries(['a', 'b', 'c'].map((n) => [n, ingest(s, obs({ agent_ref: n, source: { system: 'git', uri: `repo://synthetic/${n}` } })).canonical_id]));
    const cand = (x, y) => pending(s).find((p) => [p.a, p.b].includes(id[x]) && [p.a, p.b].includes(id[y]))?.candidate_id;
    const say = (candidate_id, decision, survivor, at) => decide(s, { candidate_id, decision, survivor, reviewer: 'reviewer-1', reason: 'synthetic', at }, allow);
    return { s, id, cand, say };
  };
  const { s, id, cand, say } = mk();
  const ab = cand('a', 'b');
  say(ab, 'distinct', null, T(1));
  check('one side may merge with a third item', say(cand('a', 'c'), 'merge', id.c, T(2)).ok);
  const before = snapshot(s);
  const r = say(cand('b', 'c'), 'merge', id.c, T(3));
  check('the merge that would join two distinct items is refused and names the decision', r.rejection?.code === 'distinct_conflict' && r.rejection.candidates.join() === ab, JSON.stringify(r));
  check('the refused merge writes nothing, and the two items stay apart', snapshot(s) === before && resolve(s, id.a).canonical_id !== resolve(s, id.b).canonical_id);
  const hint = ingest(s, obs({ agent_ref: 'b', source: { system: 'git', uri: 'repo://synthetic/b' }, source_revision: 'rev-2', content_digest: dg('b-v2'), similar_to: [id.a], observed_at: T(4) }));
  const direct = pending(s).find((p) => hint.candidates.includes(p.candidate_id));
  check('a reviewer can still overrule it on a candidate that names the pair', say(direct.candidate_id, 'merge', id.a, T(5)).ok && resolve(s, id.a).canonical_id === resolve(s, id.b).canonical_id);
  check('the log with these decisions replays to the same state', snapshot(replay(s.log)) === snapshot(s));

  const two = mk();
  two.say(two.cand('a', 'b'), 'distinct', null, T(1));
  two.say(two.cand('b', 'c'), 'merge', two.id.b, T(2));
  check('the rule holds whichever side merged first and whichever survives', two.say(two.cand('a', 'c'), 'merge', two.id.a, T(3)).rejection?.code === 'distinct_conflict');
}

// ── What a split leaves behind, and `distinct` for two that are already one ──
{
  const s = createStore();
  const id = Object.fromEntries(['a', 'b', 'c'].map((n) => [n, ingest(s, obs({ agent_ref: n, source: { system: 'git', uri: `repo://synthetic/${n}` } })).canonical_id]));
  const cand = (x, y) => [...s.candidates.values()].find((p) => [p.a, p.b].includes(id[x]) && [p.a, p.b].includes(id[y])).candidate_id;
  const say = (candidate_id, decision, survivor, reviewer, at) => decide(s, { candidate_id, decision, survivor, reviewer, reason: 'synthetic', at, ...(decision === 'split' && { evidence: [dg('what showed the merge to be wrong')] }) }, { authorize: () => true });
  const ab = cand('a', 'b'), bc = cand('b', 'c'), ac = cand('a', 'c');
  say(ab, 'merge', id.a, 'reviewer-1', T(1)); say(bc, 'merge', id.b, 'reviewer-1', T(2));
  const before = snapshot(s);
  check('distinct is refused for two that are one through a third', say(ac, 'distinct', null, 'reviewer-1', T(3)).rejection?.code === 'already_merged' && snapshot(s) === before);
  const r = say(ab, 'split', null, 'reviewer-2', T(4));
  check('a split names the merges whose reviewed pair it took apart', r.recheck.unsupported_merges.join() === bc && resolve(s, id.c).canonical_id === id.a, JSON.stringify(r.recheck));
  check('that list can be read again at any time', unsupportedMerges(s).join() === bc && unsupportedMerges(replay(s.log)).join() === bc);
  const r2 = say(bc, 'split', null, 'reviewer-2', T(5));
  check('splitting those too leaves every item on its own', r2.ok && r2.recheck.unsupported_merges.length === 0 && ['a', 'b', 'c'].every((n) => resolve(s, id[n]).canonical_id === id[n]));
  check('now distinct is accepted', say(ac, 'distinct', null, 'reviewer-1', T(6)).ok);
}

// ── A pinned name seen on the losing source again always has an open question (regression) ─
{
  const s = createStore();
  const name = { agent_id: 'collector-a', agent_ref: 'moving' };
  const see = (uri, rev, at) => ingest(s, obs({ agent_ref: 'moving', source: { system: 'git', uri }, source_revision: rev, content_digest: dg(uri + rev), observed_at: at }));
  const one = see('repo://synthetic/one', 'r1', T(1)).canonical_id;
  const two = see('repo://synthetic/two', 'r1', T(2)).canonical_id;
  const pin = (survivor, at) => decide(s, { candidate_id: pending(s)[0].candidate_id, decision: 'alias', alias: 'agent:collector-a/moving', survivor, reviewer: 'reviewer-1', reason: 'synthetic', at }, allow);
  pin(two, T(3));
  check('the pinned name resolves', resolve(s, name).canonical_id === two);
  see('repo://synthetic/one', 'r1', T(4));
  check('an exact replay does not reopen the question', resolve(s, name).canonical_id === two && pending(s).length === 0);
  see('repo://synthetic/one', 'r2', T(5));
  const open = resolve(s, name);
  check('a new revision on the losing source opens one fresh candidate', open.status === 'pending' && open.candidates.length === 1 && pending(s).length === 1, JSON.stringify(open));
  see('repo://synthetic/one', 'r3', T(6));
  check('the question is asked once while it is pending', pending(s).length === 1);
  check('it can be decided, and again after another move', pin(one, T(7)).ok && resolve(s, name).canonical_id === one
    && see('repo://synthetic/two', 'r2', T(8)).candidates.length === 1 && pin(two, T(9)).ok && resolve(s, name).canonical_id === two);
  check('the reopened questions replay to the same state', snapshot(replay(s.log)) === snapshot(s));
}

// ── A split is a ruling: a merge through a third item cannot undo it (regression) ─
{
  const mk = () => {
    const s = createStore();
    const see = (n, rev = 'rev-1') => ingest(s, obs({ agent_ref: n, source: { system: 'git', uri: `repo://synthetic/${n}` }, source_revision: rev, observed_at: T(rev === 'rev-1' ? 0 : 20) }));
    const id = Object.fromEntries(['a', 'b', 'c'].map((n) => [n, see(n).canonical_id]));
    const cand = (x, y) => pending(s).find((p) => [p.a, p.b].includes(id[x]) && [p.a, p.b].includes(id[y]))?.candidate_id;
    const say = (candidate_id, decision, survivor, reviewer, at, more) => decide(s, { candidate_id, decision, survivor, reviewer, reason: 'synthetic', at, ...(decision === 'split' && { evidence: [dg('proof')] }), ...more }, allow);
    return { s, id, see, cand, say };
  };
  const { s, id, see, cand, say } = mk();
  const ab = cand('a', 'b'), bc = cand('b', 'c');
  say(ab, 'merge', id.a, 'reviewer-1', T(1)); say(ab, 'split', null, 'reviewer-2', T(2));
  check('after a split, one side may merge with a third item', say(cand('a', 'c'), 'merge', id.a, 'reviewer-1', T(3)).ok);
  const before = snapshot(s), r = say(bc, 'merge', id.b, 'reviewer-1', T(4));
  check('the merge that would rejoin a split pair is refused, names the split and writes nothing',
    r.rejection?.code === 'distinct_conflict' && r.rejection.candidates.join() === ab && snapshot(s) === before, JSON.stringify(r));
  see('b', 'rev-2');
  check('new evidence and a reviewer can still rejoin the pair itself', say(cand('a', 'b'), 'merge', id.a, 'reviewer-1', T(21)).ok && resolve(s, id.b).canonical_id === resolve(s, id.a).canonical_id);
  check('a pair rejoined by review is no longer held apart by its old split', say(bc, 'merge', id.b, 'reviewer-1', T(22)).rejection?.code === 'merge_cycle');
  check('these decisions replay to the same state', snapshot(replay(s.log)) === snapshot(s));

  const e = mk(), x = e.cand('a', 'b');
  e.say(x, 'merge', e.id.a, 'reviewer-1', T(1));
  const n = e.s.log.length;
  for (const [what, evidence] of [['no evidence', undefined], ['an empty list', []], ['prose', ['they looked different']], ['the same entry twice', [dg('p'), dg('p')]], ['a string', dg('p')], ['21 entries', Array.from({ length: 21 }, (_, i) => dg(`p${i}`))]]) {
    check(`a split with ${what} is refused`, e.say(x, 'split', null, 'reviewer-2', T(2), { evidence }).rejection?.code === 'missing_evidence' && e.s.log.length === n);
  }
  check('a split keeps its evidence, digests and crosswalk ids alike', e.say(x, 'split', null, 'reviewer-2', T(2), { evidence: [e.id.c, dg('p')] }).ok
    && decisions(replay(e.s.log)).at(-1).evidence.join() === [e.id.c, dg('p')].sort().join());
}

// ── Replay refuses a history the rules would not have written (regression) ───
{
  const s = createStore();
  const id = Object.fromEntries(['a', 'b'].map((n) => [n, ingest(s, obs({ agent_ref: n, source: { system: 'git', uri: `repo://synthetic/${n}` } })).canonical_id]));
  const candidate_id = pending(s)[0].candidate_id;
  decide(s, { candidate_id, decision: 'merge', survivor: id.a, reviewer: 'reviewer-1', reason: 'synthetic', at: T(1) }, allow);
  decide(s, { candidate_id, decision: 'split', reviewer: 'reviewer-2', reason: 'synthetic', at: T(2), evidence: [dg('p')] }, allow);
  const bad = (type, change) => { try { replay(s.log.map((ev) => (ev.type === type ? { ...ev, ...change } : ev))); return null; } catch (e) { return e.message.match(/not legal: (\w+)/)?.[1]; } };
  const cases = [
    ['a merge approved by its proposer', 'decision_recorded', { reviewer: 'collector-a' }, 'reviewer_is_proposer'],
    ['a merge without a reason', 'decision_recorded', { reason: '' }, 'missing_reason'],
    ['a merge that moved another item', 'decision_recorded', { merged: id.a, into: id.b }, 'different_effect'],
    ['a split by the merge reviewer', 'split_recorded', { reviewer: 'reviewer-1' }, 'reviewer_is_merge_reviewer'],
    ['a split without evidence', 'split_recorded', { evidence: null }, 'missing_evidence'],
    ['an id that is not the one of its source', 'canonical_created', { source: { system: 'git', uri: 'repo://other' } }, 'identity'],
  ];
  for (const [what, type, change, code] of cases) check(`replay refuses ${what}`, bad(type, change) === code, bad(type, change));
  let twice = null; try { replay([...s.log, s.log.find((ev) => ev.type === 'split_recorded')]); } catch (e) { twice = e.message; }
  check('replay refuses the same split twice', /already_split/.test(twice), twice);
}

// ── A name that moved cannot be left with no question to answer (regression) ─
{
  const s = createStore();
  for (const [uri, at] of [['repo://synthetic/one', T(1)], ['repo://synthetic/two', T(2)]]) ingest(s, obs({ agent_ref: 'moving', source: { system: 'git', uri }, content_digest: dg(uri), observed_at: at }));
  const c = pending(s)[0], n = s.log.length;
  const say = (decision, more) => decide(s, { candidate_id: c.candidate_id, decision, reviewer: 'reviewer-1', reason: 'synthetic', at: T(3), ...more }, allow);
  check('`distinct` is no answer to a moved name', c.reason === 'agent_ref_moved' && say('distinct').rejection?.code === 'name_needs_owner' && s.log.length === n && pending(s).length === 1);
  check('pinning the name answers it', say('alias', { alias: c.alias, survivor: c.a }).ok && resolve(s, { agent_id: 'collector-a', agent_ref: 'moving' }).canonical_id === c.a);
}

// ── Order independence of the exact-duplicate rule (regression) ──────────────
{
  const feed = [obs(), obs({ agent_id: 'collector-b', agent_ref: 'B', observed_at: T(1) }), obs({ source_revision: 'rev-2', content_digest: dg('v2'), observed_at: T(2) })];
  const s1 = createStore(); for (const o of [...feed, ...feed, ...feed]) ingest(s1, o);
  const s2 = createStore(); for (const o of feed) ingest(s2, o);
  check('triple-delivered feed equals single delivery', snapshot(s1) === snapshot(s2) && s1.log.length === s2.log.length);
  check('result codes are declared', [...feed].every((o) => INGEST_RESULTS.includes(ingest(createStore(), o).result)));
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
