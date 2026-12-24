// worker/handlers/evaluate-inclusion.js — the inclusion decision job (#153).
//
// Gives every catalogued fungible asset one current decision with its reasons:
// read the stored rows, turn them into the policy's facts, run evaluate(), and
// store a decision only where it changed. No provider call.
//
//   collectFacts(universe, …)  pure: stored rows → facts and the evidence for them
//   runInclusionEvaluation(env, opts)  one tick
//
// A steward override in force is never replaced (worker/lib/inclusion.js).
// An unreadable input stops the tick: evaluating on part of the evidence would
// publish "excluded" or "unranked" for an outage.
//
// Off unless INCLUSION_JOB_ENABLED is "1", and it needs the source register
// (opts.sources): without one, every asset would look unsourced. The cron line
// goes through the integrator (#200):
//   track("evaluate-inclusion", (run) => runInclusionEvaluation(env, { run }));
import { readUniverse } from '../lib/cohort-assembly.js';
import { classify } from '../lib/classification.js';
import { evaluate, policyAt, recordDecision } from '../lib/inclusion.js';
import { blockedSubjects } from '../lib/crosswalk-store.js';
import { sourcePolicyAt } from '../lib/source-policy.js';
import { _internals as R } from '../lib/registry.js';

export const INCLUSION_JOB_VERSION = '1.0.0';
/** Decisions written per tick; the rest wait for the next one, undecided assets first. */
export const DEFAULT_MAX_WRITES = 200;
const USABLE = new Set(['observed', 'observed_zero']);
const REPRESENTS = new Set(['wraps', 'receipt_of', 'bridged_from']); // supply-netting.js (#164)
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const groupBy = (rows, key) => { const m = new Map(); for (const r of rows) { const k = r[key]; if (m.has(k)) m.get(k).push(r); else m.set(k, [r]); } return m; };

/**
 * Facts for every catalogued fungible asset. NFT collections are not read
 * here: they stay `pending` until their own evidence rules exist (#172).
 *   universe  readUniverse() output
 *   names     [{ subject_id, name_kind, value }] in force
 *   sources   the source register: [{ source_id, attests, licence_class, independence_group }]
 *   blocked   ids an open mapping conflict names (#154)
 * Returns [{ subject_id, facts, evidence, class, chains }] in id order.
 */
export function collectFacts(universe, { names = [], sources = [], blocked = [], publishable }) {
  const at = universe.at, register = new Map(sources.map((s) => [s.source_id, s]));
  const labels = groupBy(universe.labels, 'subject_id'), deps = groupBy(universe.deployments, 'asset_id');
  const prices = groupBy(universe.prices, 'subject_id'), supplies = groupBy(universe.supplies, 'subject_id');
  const edges = groupBy(universe.relationships.filter((e) => REPRESENTS.has(e.kind) && e.state !== 'closed'), 'from_id');
  const nameOf = new Map(), holders = new Map();
  // Catalogued now: a delisted asset still is (its data goes stale); a merged,
  // migrated or retired one is not, and keeps the last decision it had.
  const live = universe.assets.filter((a) => a.valid_to == null || a.valid_to > at);
  const liveIds = new Set(live.map((a) => a.id));
  for (const n of names) {
    if (!nameOf.has(n.subject_id)) nameOf.set(n.subject_id, {});
    const o = nameOf.get(n.subject_id); if (!(n.name_kind in o)) o[n.name_kind] = n.value;
  }
  for (const [id, o] of nameOf) if (o.ticker && liveIds.has(id)) { const t = o.ticker.trim().toUpperCase(); holders.set(t, (holders.get(t) || new Set()).add(id)); }
  const conflict = new Set(blocked), disputed = new Set(universe.disputed);
  // A row counts when a registered source observed it. What it may be used for
  // is the source policy's decision at ranking time (#161), not this one's.
  const usable = (rows, what) => (rows || []).filter((o) => USABLE.has(o.status) && (register.get(o.source_id)?.attests || []).some((x) => x === what || x.startsWith(what + ':')));

  return live.map((a) => {
    const own = deps.get(a.id) || [], rep = edges.get(a.id) || [];
    const price = usable(prices.get(a.id), 'price').filter((o) => o.status === 'observed'), supply = usable(supplies.get(a.id), 'supply').filter((o) => o.definition !== 'max');
    // Whatever its age: old data is its own reason (stale-data). Counting only
    // recent sources would call a real asset a ticker clone after an outage.
    const groups = new Set(price.map((o) => register.get(o.source_id).independence_group || o.source_id));
    const newest = Math.max(-Infinity, ...price.map((o) => o.observed_at), ...supply.map((o) => o.observed_at));
    const restricted = (rows) => rows.length > 0 && rows.every((o) => !publishable.includes(register.get(o.source_id).licence_class || 'unrecorded'));
    const n = nameOf.get(a.id) || {}, cls = classify(labels.get(a.id) || []).primary;
    const facts = {
      identity: conflict.has(a.id) ? 'ambiguous' : own.length ? 'resolved' : 'unresolved',
      class: cls,
      independent_sources: groups.size,
      supply_attributable: supply.length > 0,
      data_age_s: Number.isFinite(newest) ? Math.max(0, Math.floor((at - newest) / 1000)) : null,
      // One recorded, undisputed, evidenced edge names the original (#164).
      duplicate_of: rep.length === 1 && rep[0].state !== 'disputed' && rep[0].evidence_locator ? rep[0].to_id : null,
      licence_restricted: restricted(price) || restricted(supply),
      symbol: n.ticker ?? null, name: n.display_name ?? n.legal_name ?? null,
      is_native: own.some((d) => d.asset_namespace === 'slip44'),
      registered_ticker_collision: !!n.ticker && holders.get(n.ticker.trim().toUpperCase()).size > 1,
      under_review: disputed.has(a.id),
    };
    return {
      subject_id: a.id, facts, class: cls,
      chains: [...new Set(own.map((d) => `${d.chain_namespace}:${d.chain_reference}`))].sort(),
      evidence: {
        job_version: INCLUSION_JOB_VERSION, evaluated_at: at,
        deployments: own.map((d) => d.id).sort(), represents: rep.map((e) => ({ kind: e.kind, of: e.to_id, state: e.state })),
        price_obs: price.map((o) => o.obs_id).sort(), supply_obs: supply.map((o) => o.obs_id).sort(),
        independent_groups: [...groups].sort(), data_age_s: facts.data_age_s, mapping_conflict: conflict.has(a.id), correction_open: facts.under_review,
      },
    };
  }).sort((x, y) => cmp(x.subject_id, y.subject_id));
}

const unchanged = (cur, d) => !!cur && cur.decided_by_kind === 'job' && cur.policy_version === d.policy_version && cur.decision === d.decision
  && JSON.stringify(cur.reasons) === JSON.stringify(d.reasons) && cur.under_review === d.under_review && cur.risk_rating_eligible === d.risk_rating_eligible;

/** One tick. opts: { run, now, sources, maxWrites, policies, sourcePolicy }. Returns what runScheduledJob records. */
export async function runInclusionEvaluation(env, opts = {}) {
  if (String(env.INCLUSION_JOB_ENABLED || '0') !== '1') return { ok: true, skipped: 'disabled', outcome: 'skipped' };
  if (!opts.sources?.length) return { ok: true, skipped: 'no_source_register', outcome: 'skipped' };
  const now = opts.now ?? Date.now(), db = env.HEALTH_DB;
  const policy = policyAt(now, opts.policies), sourcePolicy = opts.sourcePolicy || sourcePolicyAt(now);
  if (!policy || !sourcePolicy) return { ok: true, skipped: 'no_policy_in_force', outcome: 'skipped' };
  const failed = (errorClass) => ({ ok: false, outcome: 'failed', errorClass, attempted: 0, succeeded: 0, failed: 0 });

  const [universe, conflicts] = await Promise.all([readUniverse(db, { at: now, knownAt: now }), blockedSubjects(db, { knownAt: now })]);
  if (universe.status !== 'ok') return failed(universe.reason);
  if (conflicts.status !== 'ok') return failed('crosswalk-unavailable');
  const { results: names } = await db.prepare(
    `SELECT subject_id, name_kind, value FROM registry_names WHERE state <> 'disputed' AND ${R.AS_OF_SQL} ORDER BY subject_id, recorded_at DESC, id DESC`,
  ).bind(...R.asOfBinds(now, now)).all();

  const rows = collectFacts(universe, { names, sources: opts.sources, blocked: conflicts.subjects, publishable: sourcePolicy.publishable_licence_classes });
  const current = new Map(universe.decisions.map((d) => [d.subject_id, d]));
  const counts = { included: 0, unranked: 0, excluded: 0, pending: 0 };
  const due = [];
  let overridden = 0;
  for (const r of rows) {
    const cur = current.get(r.subject_id), result = evaluate(r.facts, policy);
    if (cur?.decided_by_kind === 'steward' && cur.override_expires_at > now) { overridden++; counts[cur.decision]++; continue; }
    counts[result.decision]++;
    if (!unchanged(cur, result)) due.push({ ...r, result, fresh: !cur });
  }
  // Undecided assets first, so a small budget still ends with none left out.
  due.sort((a, b) => Number(b.fresh) - Number(a.fresh) || cmp(a.subject_id, b.subject_id));
  const max = opts.maxWrites ?? DEFAULT_MAX_WRITES, todo = due.slice(0, max);
  const by = `job:evaluate-inclusion:${opts.run?.available ? opts.run.id : now}`;
  let written = 0, refused = 0;
  for (const r of todo) {
    const w = await recordDecision(db, { subject: { subject_type: 'asset', subject_id: r.subject_id }, result: r.result, evidence: r.evidence, class: r.class, chains: r.chains, decided_at: now, decided_by: by });
    if (w.result === 'applied') written++; else if (w.result !== 'no-op') refused++;
  }
  const waiting = due.length - todo.length;
  return {
    ok: true, outcome: waiting || refused ? 'partial' : 'ok', attempted: todo.length, succeeded: todo.length - refused, failed: refused,
    errorClass: refused ? 'decision_conflict' : null, counts, evaluated: rows.length, written, waiting, overridden,
    detail: JSON.stringify({ evaluated: rows.length, written, waiting, overridden }),
  };
}
