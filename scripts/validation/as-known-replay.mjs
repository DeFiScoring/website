/* Information-at-the-time replay (Assurance X6, #826). Offline only.
 * Two bounded case timelines use explicitly synthetic analogues: a
 * shared-pool overlap case and a reserve-news case. Licensed material has
 * not been admitted.
 *
 * Each record is attributed to one of: chain_fact, common_dependency,
 * economic_claim, offchain_statement. It is staged as disclosure,
 * event_effect, detection, intervention, correction or recovery.
 *
 * An as-known packet holds only records known (and admissible) by the
 * decision time. A restated packet applies the later corrections. A paired
 * manifest digests every input, so a changed input fails verification.
 */
import { sha256 } from './walk-forward.mjs';

export const AS_KNOWN_VERSION = '0.1.0';
export const ATTRIBUTIONS = Object.freeze(['chain_fact', 'common_dependency', 'economic_claim', 'offchain_statement']);
export const STAGES = Object.freeze(['disclosure', 'event_effect', 'detection', 'intervention', 'correction', 'recovery']);
const ms = (t) => Date.parse(t);

function validate(r) {
  if (!ATTRIBUTIONS.includes(r.attribution)) throw new RangeError(`${r.id}: unknown attribution`);
  if (!STAGES.includes(r.stage)) throw new RangeError(`${r.id}: unknown stage`);
}

/**
 * timeline: { case_id, records:[{ id, stage, attribution, known_at, effective_at, subject, value, source, admissible, corrects? }],
 *             unavailable:[{ from, to, source }] }
 */
export function asKnownPacket(timeline, decision_time) {
  const t = ms(decision_time);
  timeline.records.forEach(validate);
  const blocked = timeline.records.filter((r) => r.admissible === false && ms(r.known_at) <= t).map((r) => ({ id: r.id, reason: 'source_not_admitted' }));
  const inputs = timeline.records.filter((r) => r.admissible !== false && ms(r.known_at) <= t && r.stage !== 'correction');
  const unresolved = (timeline.unavailable ?? []).filter((u) => ms(u.from) <= t).map((u) => ({ from: u.from, to: ms(u.to) <= t ? u.to : decision_time, source: u.source, state: 'unresolved_interval' }));
  return { case_id: timeline.case_id, kind: 'as_known', decision_time, inputs, unresolved, blocked };
}

/** Restated: the same decision time, with every later correction applied to the records it corrects. */
export function restatedPacket(timeline, decision_time) {
  const base = asKnownPacket(timeline, decision_time);
  const corrections = timeline.records.filter((r) => r.stage === 'correction' && r.admissible !== false);
  const inputs = timeline.records.filter((r) => r.admissible !== false && ms(r.effective_at) <= ms(decision_time) && r.stage !== 'correction')
    .map((r) => { const c = corrections.find((x) => x.corrects === r.id); return c ? { ...r, value: c.value, corrected_by: c.id } : r; });
  return { ...base, kind: 'restated', inputs, unresolved: [] };
}

/**
 * Exposure to a common dependency, counted once: positions sharing the same
 * dependency id are merged, never added once per path.
 */
export function overlapOnce(exposures) {
  // Each (dependency, position) counts once. A position reported again with a
  // different amount, or an amount that is not a finite non-negative number,
  // leaves the dependency unresolved instead of keeping whichever came first
  // (DFS-20261218-S02).
  const byDep = new Map();
  for (const e of exposures) {
    const cur = byDep.get(e.dependency) ?? { dependency: e.dependency, amount: 0, paths: [], seen: new Map(), problems: [] };
    const ok = typeof e.amount === 'number' && Number.isFinite(e.amount) && e.amount >= 0;
    if (!ok) cur.problems.push({ position: e.position, kind: 'amount_invalid' });
    else if (cur.seen.has(e.position)) { if (cur.seen.get(e.position) !== e.amount) cur.problems.push({ position: e.position, kind: 'conflicting_amounts' }); }
    else { cur.seen.set(e.position, e.amount); cur.amount += e.amount; cur.paths.push(e.position); }
    byDep.set(e.dependency, cur);
  }
  return [...byDep.values()].map(({ seen, problems, ...d }) => (problems.length
    ? { ...d, amount: null, status: 'unresolved', problems }
    : { ...d, status: 'quantified' }));
}

/**
 * Policy response from a packet: watch / review / restrict.
 * Uses chain facts and economic claims; off-chain statements alone never restrict.
 */
export function policyResponse(packet, { review_at = 0.2, restrict_at = 0.5 } = {}) {
  if (packet.blocked.length && !packet.inputs.length) return { response: 'blocked', reasons: ['source_not_admitted'] };
  const shares = packet.inputs.filter((r) => r.attribution === 'chain_fact' || r.attribution === 'economic_claim' || r.attribution === 'common_dependency')
    .map((r) => (typeof r.value === 'number' ? r.value : 0));
  const offchainOnly = packet.inputs.length > 0 && packet.inputs.every((r) => r.attribution === 'offchain_statement');
  const m = shares.length ? Math.max(...shares) : 0;
  let response = m >= restrict_at ? 'restrict' : m >= review_at ? 'review' : 'watch';
  // An off-chain statement can prompt a review but never, by itself, a restriction.
  const offchain = packet.inputs.filter((r) => r.attribution === 'offchain_statement' && typeof r.value === 'number').map((r) => r.value);
  if (response === 'watch' && offchain.some((v) => v >= review_at)) response = 'review';
  if (offchainOnly && response === 'restrict') response = 'review';
  return { response, max_signal: m, unresolved: packet.unresolved.length > 0 };
}

export function compare(timeline, decision_times, opts) {
  return decision_times.map((t) => {
    const a = policyResponse(asKnownPacket(timeline, t), opts), r = policyResponse(restatedPacket(timeline, t), opts);
    return { decision_time: t, as_known: a.response, restated: r.response, reverses: a.response !== r.response, unresolved: a.unresolved };
  });
}

/** Paired evidence and policy manifest: digests of each input and of the policy parameters. */
export function manifest(packet, policy_params) {
  const inputs = packet.inputs.map((r) => ({ id: r.id, digest: sha256(r) }));
  const body = { version: AS_KNOWN_VERSION, case_id: packet.case_id, kind: packet.kind, decision_time: packet.decision_time, inputs, policy: sha256(policy_params), unresolved: packet.unresolved, blocked: packet.blocked };
  return { ...body, manifest_hash: sha256(body) };
}

export function verifyManifest(m, store, policy_params) {
  const bad = m.inputs.filter((i) => !store[i.id] || sha256(store[i.id]) !== i.digest).map((i) => i.id);
  const policyOk = sha256(policy_params) === m.policy;
  return { ok: bad.length === 0 && policyOk, changed_inputs: bad, policy_ok: policyOk };
}

/** Independent recreation: recompute the decision from the manifest and a record store only. */
export function recreate(m, store, policy_params) {
  const v = verifyManifest(m, store, policy_params);
  if (!v.ok) return { ok: false, reason: 'digest_mismatch', ...v };
  const packet = { case_id: m.case_id, decision_time: m.decision_time, inputs: m.inputs.map((i) => store[i.id]), unresolved: m.unresolved, blocked: m.blocked };
  return { ok: true, ...policyResponse(packet, policy_params) };
}
