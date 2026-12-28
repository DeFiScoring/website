/* INT-023 (#1091): licensing and usage rights for the internal engineering-intelligence system.
 *
 * Rights-matrix, propagation, regression and adversarial checks for
 * tools/intel/lib/rights.js and tools/intel/contracts/rights.v1.json, on top of
 * the INT-022 crosswalk. Synthetic fixtures only.
 *
 *   node test/intel-rights.mjs
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createStore, ingest, decide, replay, pending, canonicalJson } from '../tools/intel/lib/crosswalk.js';
import {
  RIGHTS_VERSION, USES, STATES, SOURCES, REQUIRES, REVOCATION_ACTIONS, REASONS, REJECTIONS,
  createLedger, recordRight, recordDerivation, revoke, evaluate, matrix, permits, gate, descendants, splitRecheck,
} from '../tools/intel/lib/rights.js';

let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const dg = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const T = (d, h = 0) => `2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00Z`;
const steward = { authorize: (who) => who === 'rights-steward' };
const reviewer = { authorize: (who) => who === 'reviewer-1' };

function world() {
  const xw = createStore();
  const add = (kind, ref, uri, content, extra = {}) => ingest(xw, {
    kind, agent_id: 'collector-a', agent_ref: ref, source: { system: 'synthetic', uri }, source_revision: 'r1',
    content_digest: dg(content), observed_at: T(1), ...extra,
  }).canonical_id;
  const doc = add('resource', 'doc', 'doc://synthetic/handbook', 'handbook');
  const ev = add('evidence', 'ev', 'run://synthetic/1', 'run-1');
  const note = add('knowledge', 'note', 'kb://synthetic/note-1', 'note-1');
  return { xw, add, doc, ev, note, L: createLedger() };
}
const grant = (L, xw, subject, use, over = {}) => recordRight(L, xw, {
  subject, use, state: 'granted', source: 'licence', licence_ref: 'LIC-SYN-001', grantor: 'synthetic-owner',
  valid_from: T(1), recorded_by: 'rights-steward', recorded_at: T(1), ...over,
}, steward);

// ── Contract agrees with module ──────────────────────────────────────────────
const contract = JSON.parse(fs.readFileSync(new URL('../tools/intel/contracts/rights.v1.json', import.meta.url), 'utf8'));
check('contract version', contract.version === RIGHTS_VERSION);
for (const [k, v] of Object.entries({ uses: USES, states: STATES, sources: SOURCES, requires: REQUIRES, revocation_actions: REVOCATION_ACTIONS, reasons: REASONS, rejections: REJECTIONS })) {
  check(`contract ${k}`, canonicalJson(contract[k]) === canonicalJson(v));
}
check('six uses tracked separately', USES.length === 6 && ['storage', 'indexing', 'rag', 'training', 'commercial', 'redistribution'].every((u) => USES.includes(u)));
check('contract carries no secrets', !/sk_live|api[_-]?key|password/i.test(JSON.stringify(contract)));

// ── Default deny ─────────────────────────────────────────────────────────────
{
  const { xw, doc, L } = world();
  const m = matrix(L, xw, doc, T(5));
  check('no records → every use denied', USES.every((u) => !m[u].permitted));
  check('storage unresolved with no_record', m.storage.state === 'unresolved' && m.storage.reason === 'no_record');
  check('indexing blocked by its storage requirement', m.indexing.reason === 'requirement_not_met' && m.indexing.via.use === 'storage');
  check('unknown identity denied', evaluate(L, xw, 'int:resource:nope', 'storage', T(5)).reason === 'identity_unknown');
  check('invalid use denied', evaluate(L, xw, doc, 'resale', T(5)).reason === 'invalid_use');
  check('invalid time denied', evaluate(L, xw, doc, 'storage', 'now').reason === 'invalid_time');
}

// ── Rights matrix: each use independent; no implication ──────────────────────
{
  const { xw, doc, L } = world();
  check('storage grant recorded', grant(L, xw, doc, 'storage').ok);
  let m = matrix(L, xw, doc, T(5));
  check('storage permitted', m.storage.permitted);
  check('storage grant does not permit indexing', !m.indexing.permitted && m.indexing.reason === 'no_record');
  check('storage grant does not permit training', !m.training.permitted);
  check('storage grant does not permit redistribution', !m.redistribution.permitted);
  check('storage grant does not permit commercial', !m.commercial.permitted);
  grant(L, xw, doc, 'rag');
  check('rag grant without indexing is blocked', !evaluate(L, xw, doc, 'rag', T(5)).permitted && evaluate(L, xw, doc, 'rag', T(5)).via.use === 'indexing');
  grant(L, xw, doc, 'indexing');
  m = matrix(L, xw, doc, T(5));
  check('indexing then rag permitted', m.indexing.permitted && m.rag.permitted);
  check('rag grant does not permit training', !m.training.permitted);
  grant(L, xw, doc, 'redistribution');
  check('redistribution alone permitted', evaluate(L, xw, doc, 'redistribution', T(5)).permitted);
  check('commercial redistribution needs commercial too', !permits(L, xw, doc, ['redistribution', 'commercial'], T(5)).permitted);
  grant(L, xw, doc, 'commercial');
  check('commercial redistribution once both granted', permits(L, xw, doc, ['redistribution', 'commercial'], T(5)).permitted);
  check('permits([]) is not a permission', !permits(L, xw, doc, [], T(5)).permitted);
  recordRight(L, xw, { subject: doc, use: 'training', state: 'denied', source: 'licence', licence_ref: 'LIC-SYN-001 §4', grantor: 'synthetic-owner', valid_from: T(1), recorded_by: 'rights-steward', recorded_at: T(1) }, steward);
  check('explicit training denial', evaluate(L, xw, doc, 'training', T(5)).reason === 'denied');
  const g = gate(L, xw, [doc, 'int:resource:nope'], 'training', T(5));
  check('training gate blocks denied and unknown items', g.allowed.length === 0 && g.blocked.length === 2);
  check('indexing gate passes granted item only', gate(L, xw, [doc, 'int:resource:nope'], 'indexing', T(5)).allowed.length === 1);
}

// ── Explicit unresolved, validity windows, clock edges ───────────────────────
{
  const { xw, doc, L } = world();
  grant(L, xw, doc, 'storage', { valid_from: T(2), valid_until: T(10) });
  check('before valid_from → not permitted', !evaluate(L, xw, doc, 'storage', T(1)).permitted);
  check('at valid_from (inclusive) → permitted', evaluate(L, xw, doc, 'storage', T(2)).permitted);
  check('just before valid_until → permitted', evaluate(L, xw, doc, 'storage', '2026-12-09T23:59:59Z').permitted);
  check('at valid_until (exclusive) → expired', evaluate(L, xw, doc, 'storage', T(10)).reason === 'expired');
  recordRight(L, xw, { subject: doc, use: 'storage', state: 'unresolved', source: 'contract', grantor: 'synthetic-owner', valid_from: T(5), recorded_by: 'rights-steward', recorded_at: T(5), note: 'licence under review' }, steward);
  check('later explicit unresolved blocks', evaluate(L, xw, doc, 'storage', T(6)).reason === 'explicitly_unresolved');
  check('history before it unchanged', evaluate(L, xw, doc, 'storage', T(4)).permitted);
}

// ── Recording rules (negative) ───────────────────────────────────────────────
{
  const { xw, doc, L } = world();
  const base = { subject: doc, use: 'storage', state: 'granted', source: 'licence', licence_ref: 'LIC', grantor: 'g', valid_from: T(1), recorded_by: 'rights-steward', recorded_at: T(1) };
  const cases = [
    ['default authorize denies', base, {}, 'not_authorized'],
    ['unauthorized steward', { ...base, recorded_by: 'collector-a' }, steward, 'not_authorized'],
    ['unknown use', { ...base, use: 'resale' }, steward, 'invalid_use'],
    ['unknown state', { ...base, state: 'maybe' }, steward, 'invalid_state'],
    ['unknown source', { ...base, source: 'scraped' }, steward, 'invalid_source'],
    ['grant without licence ref', { ...base, licence_ref: undefined }, steward, 'missing_licence_ref'],
    ['bad time', { ...base, valid_from: '2026-12-01' }, steward, 'invalid_time'],
    ['empty window', { ...base, valid_until: T(1) }, steward, 'invalid_window'],
    ['unknown subject', { ...base, subject: 'int:resource:nope' }, steward, 'identity_unknown'],
  ];
  for (const [name, rec, auth, code] of cases) check(`record refused: ${name}`, recordRight(L, xw, rec, auth).rejection?.code === code);
  check('refused records write nothing', L.log.length === 0);
  check('revoke requires authorization', revoke(L, xw, { subject: doc, reason: 'x', revoked_by: 'collector-a', at: T(2) }, steward).rejection?.code === 'not_authorized');
  check('revoke requires a reason', revoke(L, xw, { subject: doc, reason: '', revoked_by: 'rights-steward', at: T(2) }, steward).rejection?.code === 'invalid_field');
  check('revoke rejects unknown use', revoke(L, xw, { subject: doc, uses: ['resale'], reason: 'x', revoked_by: 'rights-steward', at: T(2) }, steward).rejection?.code === 'invalid_use');
}

// ── Identity laundering through the crosswalk (adversarial) ──────────────────
{
  const { xw, add, doc, L } = world();
  for (const u of ['storage', 'indexing']) grant(L, xw, doc, u);
  recordRight(L, xw, { subject: doc, use: 'training', state: 'denied', source: 'licence', licence_ref: 'LIC', grantor: 'g', valid_from: T(1), recorded_by: 'rights-steward', recorded_at: T(1) }, steward);
  // another agent's alias for the same source
  ingest(xw, { kind: 'resource', agent_id: 'processor-b', agent_ref: 'H-9', source: { system: 'synthetic', uri: 'doc://synthetic/handbook' }, source_revision: 'r1', content_digest: dg('handbook'), observed_at: T(2) });
  const alias = { agent_id: 'processor-b', agent_ref: 'H-9' };
  check('alias inherits the canonical grant', evaluate(L, xw, alias, 'indexing', T(5)).permitted);
  check('alias cannot escape the training denial', evaluate(L, xw, alias, 'training', T(5)).reason === 'denied');
  // a byte-identical copy at another uri is a different item until a reviewer merges it
  const copy = add('resource', 'copy', 'doc://synthetic/mirror/handbook', 'handbook');
  check('copy at another uri inherits nothing', !evaluate(L, xw, copy, 'indexing', T(5)).permitted && evaluate(L, xw, copy, 'storage', T(5)).reason === 'no_record');
  // a grant on the copy, then a reviewed merge: the denial on the survivor still wins
  for (const u of ['storage', 'training']) grant(L, xw, copy, u);
  check('copy granted training on its own', evaluate(L, xw, copy, 'training', T(5)).permitted);
  const cand = [...xw.candidates.values()].find((c) => c.reason === 'same_content_other_source');
  check('merge decision recorded', decide(xw, { candidate_id: cand.candidate_id, decision: 'merge', reviewer: 'reviewer-1', reason: 'mirror of the same handbook', at: T(6), survivor: doc }, reviewer).ok);
  check('after merge the stricter record wins (training denied for copy)', evaluate(L, xw, copy, 'training', T(7)).reason === 'denied');
  check('after merge the stricter record wins (training denied for doc)', evaluate(L, xw, doc, 'training', T(7)).reason === 'denied');
  // an ambiguous agent ref cannot be used to read rights
  ingest(xw, { kind: 'resource', agent_id: 'processor-b', agent_ref: 'H-9', source: { system: 'synthetic', uri: 'doc://synthetic/other' }, source_revision: 'r1', content_digest: dg('other'), observed_at: T(8) });
  check('ambiguous alias is denied as identity_pending', evaluate(L, xw, alias, 'storage', T(9)).reason === 'identity_pending');
  check('cannot record a right on an ambiguous alias', recordRight(L, xw, { subject: alias, use: 'storage', state: 'granted', source: 'licence', licence_ref: 'L', grantor: 'g', valid_from: T(9), recorded_by: 'rights-steward', recorded_at: T(9) }, steward).rejection?.code === 'identity_pending');
  const rv = revoke(L, xw, { subject: alias, uses: ['storage'], reason: 'grantor withdrew', revoked_by: 'rights-steward', at: T(10) }, steward);
  check('revoking an ambiguous alias revokes every option', rv.ok && rv.seqs.length === 2 && rv.plan.items.length === 2);
}

// ── Derived items and revocation propagation ─────────────────────────────────
{
  const { xw, doc, ev, note, add, L } = world();
  for (const u of USES) { grant(L, xw, doc, u); grant(L, xw, ev, u); }
  check('derivation needs authorization', recordDerivation(L, xw, { child: note, parents: [doc, ev], recorded_by: 'collector-a', recorded_at: T(2) }).rejection?.code === 'not_authorized');
  check('derivation recorded', recordDerivation(L, xw, { child: note, parents: [doc, ev], recorded_by: 'rights-steward', recorded_at: T(2) }, steward).ok);
  check('child with no records inherits when every parent permits', evaluate(L, xw, note, 'rag', T(3)).permitted && evaluate(L, xw, note, 'rag', T(3)).via.inherited_from.length === 2);
  const summary = add('knowledge', 'sum', 'kb://synthetic/summary', 'summary');
  recordDerivation(L, xw, { child: summary, parents: [note], recorded_by: 'rights-steward', recorded_at: T(2) }, steward);
  check('grandchild inherits', evaluate(L, xw, summary, 'training', T(3)).permitted);
  check('cycle refused', recordDerivation(L, xw, { child: doc, parents: [summary], recorded_by: 'rights-steward', recorded_at: T(2) }, steward).rejection?.code === 'derivation_cycle');
  check('self derivation refused', recordDerivation(L, xw, { child: note, parents: [note], recorded_by: 'rights-steward', recorded_at: T(2) }, steward).rejection?.code === 'self_derivation');
  check('descendants are transitive', canonicalJson(descendants(L, xw, ev)) === canonicalJson([note, summary].sort()));

  // child's own grant cannot exceed a parent
  recordRight(L, xw, { subject: ev, use: 'redistribution', state: 'denied', source: 'contract', licence_ref: 'C-1', grantor: 'g', valid_from: T(3), recorded_by: 'rights-steward', recorded_at: T(3) }, steward);
  grant(L, xw, note, 'redistribution', { valid_from: T(3) });
  const r = evaluate(L, xw, note, 'redistribution', T(4));
  check('child grant capped by denied parent', !r.permitted && r.reason === 'parent_not_permitted' && r.via.parent === ev);
  check('grandchild capped too', !evaluate(L, xw, summary, 'redistribution', T(4)).permitted);

  // revoke training on doc: propagates to aliases, merged ids and derived items
  ingest(xw, { kind: 'resource', agent_id: 'processor-b', agent_ref: 'D', source: { system: 'synthetic', uri: 'doc://synthetic/handbook' }, source_revision: 'r1', content_digest: dg('handbook'), observed_at: T(2) });
  const rv = revoke(L, xw, { subject: { agent_id: 'processor-b', agent_ref: 'D' }, uses: ['indexing'], reason: 'licence terminated', revoked_by: 'rights-steward', at: T(5) }, steward);
  check('revocation through an alias recorded on the canonical', rv.ok && rv.plan.items[0].canonical_id === doc);
  check('plan lists every alias of the item', ['agent:collector-a/doc', 'agent:processor-b/D'].every((a) => rv.plan.items[0].aliases.includes(a)));
  check('plan lists derived items', canonicalJson(rv.plan.derived.map((d) => d.canonical_id)) === canonicalJson([note, summary].sort()));
  check('revoking indexing also closes rag', canonicalJson(rv.plan.items[0].actions.map((a) => a.use)) === canonicalJson(['indexing', 'rag']));
  check('plan names the purge actions', rv.plan.items[0].actions[0].action === 'purge_from_index' && rv.plan.items[0].actions[1].action === 'exclude_from_retrieval');
  check('indexing denied from revocation time', evaluate(L, xw, doc, 'indexing', T(5)).reason === 'revoked');
  check('rag denied via its requirement', evaluate(L, xw, doc, 'rag', T(6)).reason === 'requirement_not_met');
  check('derived child loses indexing', evaluate(L, xw, note, 'indexing', T(6)).reason === 'parent_not_permitted');
  check('grandchild loses rag', !evaluate(L, xw, summary, 'rag', T(6)).permitted);
  check('other uses unaffected', evaluate(L, xw, doc, 'storage', T(6)).permitted && evaluate(L, xw, doc, 'training', T(6)).permitted);
  check('history before revocation unchanged', evaluate(L, xw, doc, 'indexing', '2026-12-04T23:59:59Z').permitted);
  const logBefore = L.log.length;
  check('re-grant at the revocation instant refused', grant(L, xw, doc, 'indexing', { valid_from: T(5), licence_ref: 'LIC-SYN-002', recorded_at: T(5) }).rejection?.code === 'regrant_not_after_revocation');
  check('re-grant back-dated before the revocation refused (history is not rewritten)', grant(L, xw, doc, 'indexing', { valid_from: T(4), licence_ref: 'LIC-SYN-002', recorded_at: T(7) }).rejection?.code === 'regrant_not_after_revocation');
  check('re-grant citing the revoked licence refused', grant(L, xw, doc, 'indexing', { valid_from: T(7), recorded_at: T(7) }).rejection?.code === 'licence_ref_revoked');
  check('re-grant through an alias is held to the same rule', grant(L, xw, doc, 'indexing', { subject: { agent_id: 'processor-b', agent_ref: 'D' }, valid_from: T(7), recorded_at: T(7) }).rejection?.code === 'licence_ref_revoked');
  check('re-grant by an unauthorised actor refused', recordRight(L, xw, { subject: doc, use: 'indexing', state: 'granted', source: 'licence', licence_ref: 'LIC-SYN-002', grantor: 'g', valid_from: T(7), recorded_by: 'collector-a', recorded_at: T(7) }, steward).rejection?.code === 'not_authorized');
  check('refused re-grants write nothing', L.log.length === logBefore && evaluate(L, xw, doc, 'indexing', T(8)).reason === 'revoked');
  check('any steward re-enables with a new licence after the revocation', (() => { const r = grant(L, xw, doc, 'indexing', { valid_from: T(7), licence_ref: 'LIC-SYN-002', recorded_at: T(7) }); return r.ok && evaluate(L, xw, doc, 'indexing', T(8)).permitted && !evaluate(L, xw, doc, 'indexing', T(6)).permitted; })());
  check('rag returns with indexing (its own grant was never revoked)', evaluate(L, xw, doc, 'rag', T(8)).permitted);
  check('a revocation-free use is unaffected by the re-grant rule', grant(L, xw, doc, 'commercial', { licence_ref: 'LIC-SYN-001', valid_from: T(2), recorded_at: T(8) }).ok);

  // determinism: answers are a pure function of the log
  const copy = { ...createLedger(), log: structuredClone(L.log) };
  check('replayed ledger gives identical matrices', USES.every((u) => canonicalJson(evaluate(copy, xw, summary, u, T(8))) === canonicalJson(evaluate(L, xw, summary, u, T(8)))));
}

// ── Revocation of storage closes everything ──────────────────────────────────
{
  const { xw, doc, L } = world();
  for (const u of USES) grant(L, xw, doc, u);
  const rv = revoke(L, xw, { subject: doc, uses: ['storage'], reason: 'takedown', revoked_by: 'rights-steward', at: T(3) }, steward);
  check('storage revocation closes all six uses', rv.plan.items[0].actions.length === 6);
  check('every use denied after storage revocation', USES.every((u) => !evaluate(L, xw, doc, u, T(4)).permitted));
  check('reasons are declared', USES.every((u) => REASONS.includes(evaluate(L, xw, doc, u, T(4)).reason)));
}

// ── A denial of a group, one side re-granted after a split, then merged again ─
{
  const { xw, add, doc, L } = world();
  const copy = add('resource', 'copy', 'doc://synthetic/again', 'handbook');
  const say = (candidate_id, decision, who, at) => decide(xw, { candidate_id, decision, reviewer: who, reason: 'synthetic', at, survivor: doc, evidence: [dg('proof')] }, { authorize: () => true });
  const first = [...xw.candidates.keys()][0];
  grant(L, xw, doc, 'storage'); grant(L, xw, copy, 'storage', { licence_ref: 'LIC-SYN-002' });
  say(first, 'merge', 'reviewer-1', T(2));
  grant(L, xw, doc, 'storage', { state: 'denied', valid_from: T(3), recorded_at: T(3) });
  say(first, 'split', 'reviewer-2', T(4));
  grant(L, xw, doc, 'storage', { licence_ref: 'LIC-SYN-003', valid_from: T(5), recorded_at: T(5) });
  check('after the split only the re-granted side is permitted', evaluate(L, xw, doc, 'storage', T(6)).permitted && evaluate(L, xw, copy, 'storage', T(6)).reason === 'denied');
  const again = ingest(xw, { kind: 'resource', agent_id: 'collector-a', agent_ref: 'copy', source: { system: 'synthetic', uri: 'doc://synthetic/again' }, source_revision: 'r2', content_digest: dg('handbook'), observed_at: T(6) });
  check('setup: merged again', say(again.candidates[0], 'merge', 'reviewer-1', T(7)).ok);
  check('merging them again does not revive the grant that was denied', [doc, copy].every((id) => evaluate(L, xw, id, 'storage', T(8)).reason === 'denied'));
}

// ── Reviewed splits preserve rights attribution (#1166) ─────────────────────
{
  const { xw, add, doc, ev, note, L } = world();
  const copy = add('resource', 'copy', 'doc://synthetic/split-copy', 'handbook');
  const mergeId = [...xw.candidates.keys()][0];
  const during = { valid_from: T(3), recorded_at: T(3) };
  for (const item of [doc, copy]) for (const use of ['storage', 'commercial', 'redistribution']) grant(L, xw, item, use);
  grant(L, xw, doc, 'training');
  grant(L, xw, copy, 'training', { state: 'denied' });
  check('split rights fixture merges both sources', decide(xw, { candidate_id: mergeId, decision: 'merge', reviewer: 'reviewer-1',
    reason: 'synthetic identity match', at: T(2), survivor: doc }, reviewer).ok);
  // A backdated grant was recorded while merged, so its scope is still the merged group.
  grant(L, xw, copy, 'indexing', { ...during, valid_from: T(1) });
  grant(L, xw, copy, 'commercial', { ...during, state: 'denied' });
  grant(L, xw, doc, 'training', during);
  revoke(L, xw, { subject: copy, uses: ['redistribution'], reason: 'synthetic revocation', revoked_by: 'rights-steward', at: T(4) }, steward);
  recordDerivation(L, xw, { child: ev, parents: [doc], recorded_by: 'rights-steward', recorded_at: T(4) }, steward);
  recordDerivation(L, xw, { child: note, parents: [ev], recorded_by: 'rights-steward', recorded_at: T(4) }, steward);
  const historical = canonicalJson(L.log);
  const split = decide(xw, { candidate_id: mergeId, decision: 'split', reviewer: 'reviewer-2', evidence: [dg('proof')],
    reason: 'synthetic review separated the sources', at: T(6) }, { authorize: (who) => who === 'reviewer-2' });
  const both = (use, predicate, ledger = L, store = xw) => [doc, copy].every((id) => predicate(evaluate(ledger, store, id, use, T(7))));
  check('split retains the original rights ledger and separates the identities', split.ok && canonicalJson(L.log) === historical);
  check('pre-merge rights stay with their original sides and the stricter record wins',
    evaluate(L, xw, doc, 'training', T(7)).permitted && evaluate(L, xw, copy, 'training', T(7)).reason === 'denied');
  check('a right recorded while merged applies to both sides regardless of effective date', both('indexing', (r) => r.permitted));
  check('a merged denial remains enforced on both sides', both('commercial', (r) => r.reason === 'denied'));
  check('a merged revocation remains enforced on both sides', both('redistribution', (r) => r.reason === 'revoked'));
  check('a split cannot evade the existing licence re-grant rule', grant(L, xw, copy, 'redistribution', { valid_from: T(7), recorded_at: T(7) }).rejection?.code === 'licence_ref_revoked');
  check('a derivation recorded on the group stays bound to both sides and remains transitive',
    [doc, copy].every((id) => descendants(L, xw, id).join() === [ev, note].sort().join()));
  const recheck = splitRecheck(L, xw, split.recheck);
  check('INT-029 re-check identifies both sides, their aliases, all uses and transitive derivations',
    recheck.canonical_ids.join() === [doc, copy].sort().join() && recheck.derived.join() === [ev, note].sort().join()
    && recheck.aliases.includes('agent:collector-a/copy') && recheck.aliases.includes('agent:collector-a/note')
    && recheck.uses.join() === USES.join());

  const legacy = { ...createLedger(), log: JSON.parse(JSON.stringify(L.log)).map(({ subjects, child_scope, parent_scope, ...event }) => event) };
  const reconstructed = replay(JSON.parse(JSON.stringify(xw.log)));
  check('legacy ledgers recover merged rights scopes from recording times and crosswalk history',
    both('indexing', (r) => r.permitted, legacy, reconstructed)
    && both('commercial', (r) => r.reason === 'denied', legacy, reconstructed)
    && both('redistribution', (r) => r.reason === 'revoked', legacy, reconstructed)
    && evaluate(legacy, reconstructed, copy, 'training', T(7)).reason === 'denied');
  check('legacy derivations and re-check lists survive replay',
    canonicalJson(splitRecheck(legacy, reconstructed, split.recheck)) === canonicalJson(recheck));
  grant(L, xw, copy, 'rag', { valid_from: T(7), recorded_at: T(7) });
  check('a new right after the split is scoped to the selected side', evaluate(L, xw, copy, 'rag', T(7)).permitted
    && !evaluate(L, xw, doc, 'rag', T(7)).permitted);
}

{
  const { xw, add, doc, ev, L } = world();
  const other = add('resource', 'tied', 'doc://synthetic/tied-copy', 'handbook');
  const candidate_id = [...xw.candidates.keys()][0];
  grant(L, xw, doc, 'storage', { recorded_at: T(2) });
  grant(L, xw, ev, 'storage');
  const derivation = recordDerivation(L, xw, { child: doc, parents: [ev], recorded_by: 'rights-steward', recorded_at: T(2) }, steward);
  const revocation = revoke(L, xw, { subject: doc, uses: ['storage'], reason: 'restrict', revoked_by: 'rights-steward', at: T(2) }, steward);
  decide(xw, { candidate_id, decision: 'merge', reviewer: 'reviewer-1', reason: 'synthetic merge', at: T(2), survivor: doc }, reviewer);
  decide(xw, { candidate_id, decision: 'split', reviewer: 'reviewer-2', reason: 'synthetic split', at: T(3), evidence: [dg('proof')] }, { authorize: () => true });
  const legacy = { ...L, log: L.log.map(({ subjects, child_scope, parent_scope, ...event }) => event) };
  const only = (...seqs) => ({ ...legacy, log: legacy.log.filter((row) => seqs.includes(row.seq)) });
  check('a same-time legacy grant stays on the certainly attributed side', evaluate(only(0), xw, doc, 'storage', T(4)).permitted
    && !evaluate(only(0), xw, other, 'storage', T(4)).permitted);
  check('a same-time legacy revocation restricts both possible sides', [doc, other].every((id) => evaluate(only(...revocation.seqs), xw, id, 'storage', T(4)).reason === 'revoked'));
  check('a same-time legacy derivation cannot grant rights to a possibly affected side',
    evaluate(only(1, derivation.seq), xw, doc, 'storage', T(4)).permitted
    && !evaluate(only(1, derivation.seq), xw, other, 'storage', T(4)).permitted);
}

// ── A merge can only tighten rights (regression) ─────────────────────────────
{
  const w = world();
  const copy = w.add('resource', 'copy', 'doc://synthetic/copy', 'handbook', { agent_id: 'collector-b' });
  const cand = pending(w.xw).find((c) => c.a === copy || c.b === copy).candidate_id;
  const merge = (survivor, at) => decide(w.xw, { candidate_id: cand, decision: 'merge', reviewer: 'reviewer-1', reason: 'synthetic merge', at, survivor }, reviewer);
  grant(w.L, w.xw, w.doc, 'storage');
  check('before the merge only the granted item is permitted', evaluate(w.L, w.xw, w.doc, 'storage', T(5)).permitted && !evaluate(w.L, w.xw, copy, 'storage', T(5)).permitted);
  merge(w.doc, T(2));
  check('an item with no right does not become usable by merging', [w.doc, copy].every((id) => { const r = evaluate(w.L, w.xw, id, 'storage', T(5)); return !r.permitted && r.reason === 'member_not_covered'; }));
  grant(w.L, w.xw, w.doc, 'storage', { recorded_at: T(3), licence_ref: 'LIC-SYN-GROUP' });
  check('a grant recorded on the merged group covers every member', [w.doc, copy].every((id) => evaluate(w.L, w.xw, id, 'storage', T(5)).permitted));
  decide(w.xw, { candidate_id: cand, decision: 'split', reviewer: 'reviewer-2', reason: 'synthetic split', at: T(4), evidence: [dg('proof')] }, { authorize: () => true });
  check('after a split both sides keep the group grant they were given', [w.doc, copy].every((id) => evaluate(w.L, w.xw, id, 'storage', T(5)).permitted));
}
{
  const w = world();
  const copy = w.add('resource', 'copy', 'doc://synthetic/copy', 'handbook', { agent_id: 'collector-b' });
  const cand = pending(w.xw).find((c) => c.a === copy || c.b === copy).candidate_id;
  grant(w.L, w.xw, w.doc, 'storage');
  grant(w.L, w.xw, copy, 'storage', { licence_ref: 'LIC-SYN-COPY' });
  decide(w.xw, { candidate_id: cand, decision: 'merge', reviewer: 'reviewer-1', reason: 'synthetic merge', at: T(2), survivor: w.doc }, reviewer);
  check('separate grants on each member together cover the group', evaluate(w.L, w.xw, w.doc, 'storage', T(5)).permitted);
}
{
  const w = world();
  const copy = w.add('knowledge', 'note-copy', 'kb://synthetic/note-copy', 'note-1', { agent_id: 'collector-b' });
  const cand = pending(w.xw).find((c) => c.a === copy || c.b === copy).candidate_id;
  grant(w.L, w.xw, w.doc, 'storage');
  recordDerivation(w.L, w.xw, { child: w.note, parents: [w.doc], recorded_by: 'rights-steward', recorded_at: T(1) }, steward);
  check('the derived item inherits', evaluate(w.L, w.xw, w.note, 'storage', T(5)).permitted);
  decide(w.xw, { candidate_id: cand, decision: 'merge', reviewer: 'reviewer-1', reason: 'synthetic merge', at: T(2), survivor: w.note }, reviewer);
  check('an item outside the derivation does not inherit by merging', evaluate(w.L, w.xw, copy, 'storage', T(5)).reason === 'member_not_covered');
}

// ── A re-grant after a merge takes effect (regression) ───────────────────────
{
  const w = world();
  const copy = w.add('resource', 'copy', 'doc://synthetic/copy', 'handbook', { agent_id: 'collector-b' });
  const cand = pending(w.xw).find((c) => c.a === copy || c.b === copy).candidate_id;
  grant(w.L, w.xw, copy, 'storage');
  revoke(w.L, w.xw, { subject: copy, uses: ['storage'], reason: 'synthetic', revoked_by: 'rights-steward', at: T(2) }, steward);
  decide(w.xw, { candidate_id: cand, decision: 'merge', reviewer: 'reviewer-1', reason: 'synthetic merge', at: T(3), survivor: w.doc }, reviewer);
  check('the revocation follows the member into the group', evaluate(w.L, w.xw, w.doc, 'storage', T(4)).reason === 'revoked');
  const re = grant(w.L, w.xw, w.doc, 'storage', { licence_ref: 'LIC-SYN-NEW', valid_from: T(5), recorded_at: T(5) });
  check('an accepted re-grant on the group lifts it from its start date', re.ok && evaluate(w.L, w.xw, copy, 'storage', T(6)).permitted && evaluate(w.L, w.xw, copy, 'storage', T(4)).reason === 'revoked');
  // A later record that starts before the revocation (recordRight refuses one; a hand-made ledger could hold it).
  const backdated = { ...w.L, log: w.L.log.map((e) => (e === w.L.log.at(-1) ? { ...e, valid_from: T(1) } : e)) };
  check('a right that starts before the revocation does not lift it', evaluate(backdated, w.xw, copy, 'storage', T(6)).reason === 'revoked');
  revoke(w.L, w.xw, { subject: w.doc, uses: ['storage'], reason: 'synthetic again', revoked_by: 'rights-steward', at: T(7) }, steward);
  check('a later revocation applies again', evaluate(w.L, w.xw, copy, 'storage', T(8)).reason === 'revoked');
}
{
  const w = world();
  const copy = w.add('resource', 'copy', 'doc://synthetic/copy', 'handbook', { agent_id: 'collector-b' });
  const cand = pending(w.xw).find((c) => c.a === copy || c.b === copy).candidate_id;
  const by = (decision, at, reviewer_) => decide(w.xw, { candidate_id: cand, decision, reviewer: reviewer_, reason: 'synthetic', at, survivor: w.doc, evidence: [dg('proof')] }, { authorize: () => true });
  by('merge', T(2), 'reviewer-1');
  grant(w.L, w.xw, w.doc, 'storage', { recorded_at: T(2) });
  revoke(w.L, w.xw, { subject: w.doc, uses: ['storage'], reason: 'synthetic', revoked_by: 'rights-steward', at: T(3) }, steward);
  by('split', T(4), 'reviewer-2');
  grant(w.L, w.xw, w.doc, 'storage', { licence_ref: 'LIC-SYN-DOC-ONLY', valid_from: T(5), recorded_at: T(5) });
  check('a re-grant of one side after a split does not lift the other side', evaluate(w.L, w.xw, w.doc, 'storage', T(6)).permitted && evaluate(w.L, w.xw, copy, 'storage', T(6)).reason === 'revoked');
}

{
  const w = world();
  const loose = (answer) => ({ authorize: () => answer });
  const req = { subject: w.doc, use: 'storage', state: 'granted', source: 'licence', licence_ref: 'LIC-SYN-001', grantor: 'synthetic-owner', valid_from: T(1), recorded_by: 'rights-steward', recorded_at: T(1) };
  const answers = ['yes', 1, {}, Promise.resolve(false)];
  check('only an authorizer that answers exactly true can record or revoke', answers.every((a) => recordRight(w.L, w.xw, req, loose(a)).ok === false)
    && grant(w.L, w.xw, w.doc, 'storage').ok
    && answers.every((a) => revoke(w.L, w.xw, { subject: w.doc, uses: ['storage'], reason: 'synthetic', revoked_by: 'someone', at: T(2) }, loose(a)).ok === false));
  check('a date that does not exist is refused, not rolled into the next month', ['2026-02-30T00:00:00Z', '2027-02-29T00:00:00Z'].every((valid_until) => grant(w.L, w.xw, w.doc, 'storage', { valid_until }).ok === false));
  revoke(w.L, w.xw, { subject: w.doc, uses: ['storage'], reason: 'synthetic', revoked_by: 'rights-steward', at: T(3) }, steward);
  check('a revoked licence cannot come back under another spelling', ['LIC-SYN-001 ', 'lic-syn-001', 'LIC-SYN\u200b-001'.replace('\u200b', '') + '\t', '\uff2cIC-SYN-001']
    .every((licence_ref) => grant(w.L, w.xw, w.doc, 'storage', { licence_ref, valid_from: T(4), recorded_at: T(4) }).ok === false));
  check('a new licence can', grant(w.L, w.xw, w.doc, 'storage', { licence_ref: 'LIC-SYN-002', valid_from: T(4), recorded_at: T(4) }).ok);
}
{
  // The older grant starts after the revocation, and the newer licence has ended by then.
  const w = world();
  grant(w.L, w.xw, w.doc, 'storage', { licence_ref: 'LIC-SYN-LATER', valid_from: T(20) });
  revoke(w.L, w.xw, { subject: w.doc, uses: ['storage'], reason: 'synthetic', revoked_by: 'rights-steward', at: T(3) }, steward);
  grant(w.L, w.xw, w.doc, 'storage', { licence_ref: 'LIC-SYN-SHORT', valid_from: T(4), valid_until: T(10), recorded_at: T(4) });
  check('a revoked grant that was due to start later does not start', evaluate(w.L, w.xw, w.doc, 'storage', T(5)).permitted && !evaluate(w.L, w.xw, w.doc, 'storage', T(21)).permitted, evaluate(w.L, w.xw, w.doc, 'storage', T(21)));
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
