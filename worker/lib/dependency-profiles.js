/* Oracle and bridge dependency profiles (#521). Research slice: pure, no I/O,
 * no route. Cards: docs/models/cards/research/bridge-profile.md and
 * docs/models/cards/research/oracle-profile.md. Tests: test/dependency-profiles.mjs.
 *
 * A profile is a set of dated, sourced facts and findings. It is NOT a rating
 * until it passes #186: it carries no score, band, severity, probability of
 * compromise or count of oracles used as a quality measure.
 *
 * Reference functions, each reproducing its fixture exactly:
 *  - factState(): one fact from dated observations (value, none, unknown, stale, conflicting).
 *  - bridgeProfile() / oracleProfile(): the facts of a card, the profile state and findings.
 *  - bridgeExposure(): total value of all representations resting on a bridge,
 *    read from the #517 view (depends_on:bridge), each representation once,
 *    with the unpriced ones shown.
 *  - reconcileBacking(): escrowed against minted supply (`unreconciled`, #164).
 *  - feedAge(): age of a feed against its own update rule.
 *  - divergence(): feed price against the platform's corroborated market price.
 *  - cusum(): change detection on a divergence series, alerting support only.
 *  - criticalFindings(): facts that qualify dependents' status instead of being blended (#178, #184).
 * Exact decimals (worker/lib/decimal.js); times are unix ms integers.
 */
import * as D from './decimal.js';
import { feedsByAsset } from './dependency-graph.js';

export const PROFILE_VERSION = 'dependency-profiles@0.1.0-draft';
export const FACT_STATES = Object.freeze(['value', 'none', 'unknown', 'stale', 'conflicting']);
export const PROFILE_STATES = Object.freeze(['draft', 'facts-only', 'gate-passed', 'withheld']);
export const AVAILABILITY = Object.freeze(['M2-external', 'later-first-party', 'unavailable']);
const SCALE = 12;
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// evidence_type: worker/lib/evidence.js taxonomy (#194). source_class: where the fact is read.
// owner_operated_node: whether reading it at M2 needs a node the owner runs (none may).
const fact = (key, question, unit, evidence_type, source_class, availability, extra = {}) =>
  Object.freeze({ key, question, unit, evidence_type, source_class, availability, owner_operated_node: false, ...extra });

export const BRIDGE_FACTS = Object.freeze([
  fact('verification_design', 'How is a message or transfer verified on the destination?', 'enum: external_validators | optimistic | light_client | validity_proof | native_burn_mint | custodial', 'issuer_disclosure', 'project_documentation', 'M2-external'),
  fact('verifier_set', 'Who verifies, and is their independence a reviewed statement?', 'list of verifier entity ids + reviewed independence statement', 'curated_research', 'steward_review', 'M2-external'),
  fact('signing_threshold', 'How many of the verifier set must sign?', 'm-of-n (two integers)', 'chain_state', 'contract_read', 'M2-external'),
  fact('upgrade_authority', 'Who can upgrade the bridge contracts, and after what delay?', 'holder type (eoa | multisig | governance | timelock) + delay in seconds', 'chain_state', 'contract_read', 'M2-external'),
  fact('pause_authority', 'Who can pause transfers, and after what delay?', 'holder type + delay in seconds', 'chain_state', 'contract_read', 'M2-external'),
  fact('rate_limit', 'Is outflow rate-limited, and by how much?', 'amount per period (token units), or none', 'chain_state', 'contract_read', 'M2-external'),
  fact('withdrawal_delay', 'How long between initiating and completing a withdrawal?', 'seconds', 'chain_state', 'contract_read', 'M2-external'),
  fact('escrowed_supply', 'How much of the canonical asset is locked on the source network?', 'token units of the canonical asset', 'chain_state', 'contract_read', 'M2-external', { per: 'representation' }),
  fact('minted_supply', 'How much of the representation exists on the destination?', 'token units of the representation', 'chain_state', 'contract_read', 'M2-external', { per: 'representation' }),
  fact('source_finality_assumption', 'After how much source-network confirmation does the bridge act?', 'blocks or seconds, with the network\'s finality rule', 'issuer_disclosure', 'project_documentation', 'M2-external'),
  fact('recorded_loss_events', 'Which loss events are recorded against the bridge?', 'list of loss-event ids (#507)', 'curated_research', 'loss_event_record', 'M2-external'),
]);

export const ORACLE_FACTS = Object.freeze([
  fact('feed', 'Which feed does the consumer read?', 'feed deployment id (dep_)', 'chain_state', 'contract_read', 'M2-external'),
  fact('source_count', 'How many sources feed the aggregation? (a fact, never a quality measure)', 'integer', 'chain_state', 'contract_read', 'M2-external'),
  fact('aggregation_method', 'How are the sources combined?', 'enum: median | mean | twap | single_source | other', 'issuer_disclosure', 'project_documentation', 'M2-external'),
  fact('update_rule', 'When must the feed update?', 'heartbeat in seconds + deviation trigger in basis points', 'chain_state', 'contract_read', 'M2-external'),
  fact('fallback', 'What does the consumer read when the feed fails?', 'feed id, or none', 'chain_state', 'contract_read', 'M2-external'),
  fact('circuit_breaker', 'Does the consumer bound accepted answers?', 'min/max answer or deviation bound, or none', 'chain_state', 'contract_read', 'M2-external'),
  fact('sequencer_dependence', 'Does the feed depend on a rollup sequencer being up?', 'boolean + sequencer uptime feed id', 'chain_state', 'contract_read', 'M2-external'),
  fact('config_authority', 'Who can change the feed or the consumer\'s oracle configuration, and after what delay?', 'holder type + delay in seconds', 'chain_state', 'contract_read', 'M2-external'),
  fact('manipulation_cost', 'What would moving the underlying venues cost? (feasibility note only)', 'USD, with method', 'derived', 'first_party_depth_reads', 'later-first-party', { feasibility_note_only: true }),
]);

export const ORACLE_FEATURES = Object.freeze([
  { key: 'feed_age', unit: 'seconds since the last update, against the feed\'s own heartbeat', limit: 'its own update rule; any further limit is set after baseline measurement' },
  { key: 'divergence', unit: 'fraction (feed − market) / market, 12 dp half-even', limit: 'to be set after baseline measurement' },
  { key: 'market_venues', unit: 'venues behind the corroborated market price', limit: null },
]);

// One text per JSON value: the order of keys never matters, the order of a list does.
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/* ---------- facts ---------- */

/**
 * One fact from dated observations.
 * obs: [{ key, value, as_of (ms), source, evidence_id }]; value null means a recorded "none".
 * An observation with no value at all records nothing and is not visible.
 * Rules: only observations at or before as_of are visible; none visible → unknown;
 * the latest date decides; two sources disagreeing at that date → conflicting,
 * in either order; latest older than max_age_ms → stale.
 */
export function factState(obs, key, { as_of, max_age_ms = null } = {}) {
  const visible = (obs || []).filter((o) => o.key === key && o.value !== undefined && Number.isSafeInteger(o.as_of) && o.as_of <= as_of && o.source && o.evidence_id);
  if (!visible.length) return { key, state: 'unknown', value: null, as_of: null, evidence: [] };
  const latest = Math.max(...visible.map((o) => o.as_of));
  const at = visible.filter((o) => o.as_of === latest);
  const values = [...new Set(at.map((o) => canon(o.value)))].sort();
  const evidence = at.map((o) => ({ evidence_id: o.evidence_id, source: o.source })).sort((a, b) => cmpStr(a.evidence_id, b.evidence_id) || cmpStr(a.source, b.source));
  if (values.length > 1) return { key, state: 'conflicting', value: null, values: values.map((v) => JSON.parse(v)), as_of: latest, evidence };
  if (max_age_ms != null && as_of - latest > max_age_ms) return { key, state: 'stale', value: JSON.parse(values[0]), as_of: latest, evidence };
  const value = JSON.parse(values[0]);
  return { key, state: value === null ? 'none' : 'value', value, as_of: latest, evidence };
}

// Matched on whole name parts, so `upgrade_authority` is not read as `grade`.
const FORBIDDEN_KEYS = /(^|_)(probability|probabilities|likelihood|chance|score|rating|grade|severity|quality)(_|$)/i;
function checkNoRatingFields(obj, path = '') {
  const bad = [];
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (FORBIDDEN_KEYS.test(k)) bad.push(path + k);
      bad.push(...checkNoRatingFields(v, path + k + '.'));
    }
  }
  return bad;
}

/**
 * Failure paths in words. Each: { condition, limits_damage, recovery_depends_on, evidence_id|null, tag? }.
 * Without an evidence item a path is marked "not evidenced". A path tagged
 * `later-first-party` is a feasibility note (manipulation cost), not a finding.
 * Any field naming a probability or likelihood is refused, and so is a path whose words state one.
 */
const PROBABILITY_WORDS = /\b(probabilit(y|ies)|probable|likelihoods?|likely|chances?|odds)\b/i;
export function failurePaths(paths) {
  const problems = checkNoRatingFields(paths);
  if (problems.length) return { ok: false, error: 'invalid_request', reason: 'failure paths state no probability, likelihood or rating', fields: problems };
  const worded = (paths || []).filter((p) => [p.condition, p.limits_damage, p.recovery_depends_on].some((t) => PROBABILITY_WORDS.test(String(t ?? ''))));
  if (worded.length) return { ok: false, error: 'invalid_request', reason: 'failure paths state no probability, likelihood or rating', paths: worded.map((p) => p.condition) };
  const out = (paths || []).map((p) => ({
    condition: p.condition, limits_damage: p.limits_damage ?? null, recovery_depends_on: p.recovery_depends_on ?? null,
    evidence: p.evidence_id ? { evidence_id: p.evidence_id } : 'not evidenced',
    kind: p.tag === 'later-first-party' ? 'feasibility_note' : 'failure_path',
    ...(p.tag ? { tag: p.tag } : {}),
  }));
  const misTagged = out.filter((p) => /manipulat/i.test(p.condition) && p.kind !== 'feasibility_note');
  if (misTagged.length) return { ok: false, error: 'invalid_request', reason: 'manipulation-cost analysis appears only as a feasibility note tagged later-first-party' };
  return { ok: true, paths: out };
}

/** An observed value may not smuggle a rating or a probability into a profile as a "fact". */
function ratingObservations(obs) {
  const fields = (obs || []).flatMap((o) => checkNoRatingFields(o.value, `${o.key}.`));
  return fields.length ? { ok: false, error: 'invalid_request', reason: 'an observed fact carries no probability, likelihood or rating', fields } : null;
}

function profileState(facts, { gate } = {}) {
  const states = Object.values(facts).map((f) => f.state);
  if (!states.length || states.every((s) => s === 'unknown')) return 'withheld';
  if (states.some((s) => s === 'unknown' || s === 'stale' || s === 'conflicting')) return 'draft';
  // Only #186 can move a profile past facts-only; the caller passes its recorded outcome.
  return gate?.issue === '#186' && gate?.passed === true ? 'gate-passed' : 'facts-only';
}

/* ---------- bridge ---------- */

/** Escrowed against minted supply, same token units. escrowed < minted → unreconciled (#164) with the gap. */
export function reconcileBacking({ escrowed, minted } = {}) {
  if (!D.isDecimal(escrowed ?? '') || !D.isDecimal(minted ?? '')) return { state: 'unknown', reason: 'escrowed or minted supply not observed' };
  if (D.cmp(escrowed, '0') < 0 || D.cmp(minted, '0') < 0) return { state: 'unknown', reason: 'a supply cannot be negative' };
  if (D.cmp(escrowed, minted) < 0) return { state: 'unreconciled', escrowed: D.normalize(escrowed), minted: D.normalize(minted), gap: D.sub(minted, escrowed) };
  return { state: 'reconciled', escrowed: D.normalize(escrowed), minted: D.normalize(minted), surplus: D.sub(escrowed, minted) };
}

/**
 * Total value of all representations resting on a bridge.
 * view: graphAsOf(...).view; caps: [{ asset_id, value (USD decimal)|null, as_of (ms), source }] (#111 capitalization).
 * Each representation counts once, whatever number of edges or observations;
 * its latest observation at or before as_of is used. Different values at that
 * date make it `conflicting`: neither is picked. A representation without one
 * value is listed under `unpriced`, and the share is shown by count.
 */
export function bridgeExposure(view, bridge_id, caps, { as_of, contract_balance = null } = {}) {
  const reps = [...new Set(view.edges.filter((e) => e.state === 'current' && e.kind === 'depends_on' && e.dependency_type === 'bridge' && e.to === bridge_id).map((e) => e.from))].sort();
  const rows = reps.map((id) => {
    const seen = (caps || []).filter((c) => c.asset_id === id && Number.isSafeInteger(c.as_of) && c.as_of <= as_of);
    const latest = seen.length ? Math.max(...seen.map((c) => c.as_of)) : null;
    const at = seen.filter((c) => c.as_of === latest).sort((a, b) => cmpStr(String(a.source), String(b.source)));
    const valued = at.filter((c) => D.isDecimal(c.value ?? '') && D.cmp(c.value, '0') >= 0);
    const values = [...new Set(valued.map((c) => D.normalize(c.value)))].sort(D.cmp);
    if (values.length > 1) return { asset_id: id, value: null, values, as_of: latest, source: null, sources: [...new Set(valued.map((c) => c.source))], status: 'conflicting' };
    return values.length ? { asset_id: id, value: values[0], as_of: latest, source: valued[0].source, status: 'priced' }
      : { asset_id: id, value: null, as_of: latest, source: at[0]?.source ?? null, status: 'unpriced' };
  });
  const priced = rows.filter((r) => r.status === 'priced');
  const unpriced = rows.filter((r) => r.status !== 'priced');
  return {
    bridge_id, representations: rows,
    total_priced_value: D.sum(priced.map((r) => r.value)),
    unpriced: unpriced.map((r) => r.asset_id),
    unpriced_share_by_count: rows.length ? D.div(String(unpriced.length), String(rows.length), SCALE) : null,
    contract_balance: contract_balance ? { ...contract_balance, note: 'shown beside the representation total; neither is derived from the other' } : null,
    state: !rows.length ? 'none_recorded' : unpriced.length ? 'partial' : 'complete',
  };
}

/**
 * input: { bridge_id, observations[], failure_paths[], representations: [{ asset_id, escrowed, minted }] }
 * opts:  { as_of, max_age_ms, gate }
 */
export function bridgeProfile(input, { as_of, max_age_ms = null, gate = null } = {}) {
  const refused = ratingObservations(input.observations);
  if (refused) return refused;
  const facts = {};
  for (const f of BRIDGE_FACTS.filter((x) => !x.per)) {
    facts[f.key] = { ...factState(input.observations, f.key, { as_of, max_age_ms }), unit: f.unit, evidence_type: f.evidence_type, source_class: f.source_class, availability: f.availability };
  }
  const fp = failurePaths(input.failure_paths);
  if (!fp.ok) return fp;
  const backing = (input.representations || []).map((r) => ({ asset_id: r.asset_id, ...reconcileBacking(r) })).sort((a, b) => cmpStr(a.asset_id, b.asset_id));
  const profile = {
    profile_version: PROFILE_VERSION, subject: { type: 'bridge', id: input.bridge_id }, as_of,
    state: profileState(facts, { gate }), facts, backing, failure_paths: fp.paths,
    note: 'Dated facts and findings, not a rating; no probability of compromise is given.',
  };
  profile.critical_findings = criticalFindings({ bridge: profile });
  return { ok: true, profile };
}

/* ---------- oracle ---------- */

/**
 * Feed age against the feed's own update rule.
 * updates: [{ at (ms) }]; rule: { heartbeat_s (integer) }. Age in whole seconds is exact
 * (ms difference / 1000 as a decimal string).
 */
export function feedAge(updates, rule, { as_of }) {
  const seen = (updates || []).filter((u) => Number.isSafeInteger(u.at) && u.at <= as_of);
  if (!seen.length) return { state: 'unknown', reason: 'no update observed at or before as_of', age_seconds: null };
  if (!Number.isSafeInteger(rule?.heartbeat_s) || rule.heartbeat_s <= 0) return { state: 'unknown', reason: 'update rule not observed', age_seconds: null };
  const last = Math.max(...seen.map((u) => u.at));
  const age = D.div(String(as_of - last), '1000', 3);
  const stale = D.cmp(age, String(rule.heartbeat_s)) > 0;
  return { state: stale ? 'stale_beyond_rule' : 'within_rule', age_seconds: age, heartbeat_seconds: String(rule.heartbeat_s), last_update_at: last,
    overdue_seconds: stale ? D.sub(age, String(rule.heartbeat_s)) : '0' };
}

/**
 * (feed − market) / market, 12 dp half-even. The market price must be the
 * platform's corroborated price (#177/#184), with its venues; otherwise unknown.
 */
export function divergence(feedPrice, market) {
  if (!D.isDecimal(feedPrice ?? '')) return { state: 'unknown', reason: 'no feed answer', value: null };
  if (!market || !D.isDecimal(market.price ?? '') || market.corroborated !== true) return { state: 'unknown', reason: 'no corroborated market price', value: null };
  if (D.isZero(market.price)) return { state: 'unknown', reason: 'market price is zero', value: null };
  return { state: 'value', value: D.div(D.sub(feedPrice, market.price), market.price, SCALE), feed: D.normalize(feedPrice), market: D.normalize(market.price),
    venues: [...(market.venues || [])].sort(), market_as_of: market.as_of ?? null };
}

/**
 * Two-sided CUSUM on a divergence series (decimal strings), exact:
 *   S⁺ₜ = max(0, S⁺ₜ₋₁ + xₜ − target − k),  S⁻ₜ = max(0, S⁻ₜ₋₁ − xₜ + target − k).
 * Flags the first index where either exceeds h. k and h are inputs, to be set
 * after baseline measurement. A flag asks for review: it is not evidence of
 * manipulation and is no rating input without #185.
 */
export function cusum(series, { target = '0', k, h } = {}) {
  if (![target, k, h].every((x) => D.isDecimal(x ?? '')) || D.cmp(k, '0') < 0 || D.cmp(h, '0') <= 0) return { ok: false, error: 'invalid_request', reason: 'target, k ≥ 0 and h > 0 are required decimals' };
  if (!Array.isArray(series) || !series.every((x) => D.isDecimal(x))) return { ok: false, error: 'invalid_request', reason: 'series of decimal strings' };
  let up = '0', down = '0';
  for (let i = 0; i < series.length; i++) {
    up = D.max('0', D.sub(D.sub(D.add(up, series[i]), target), k));
    down = D.max('0', D.sub(D.add(D.sub(down, series[i]), target), k));
    if (D.cmp(up, h) > 0 || D.cmp(down, h) > 0) {
      return { ok: true, flagged: true, first_index: i, direction: D.cmp(up, h) > 0 ? 'up' : 'down', statistic: D.cmp(up, h) > 0 ? up : down,
        params: { target, k, h }, note: CUSUM_NOTE };
    }
  }
  return { ok: true, flagged: false, first_index: null, final: { up, down }, params: { target, k, h }, note: CUSUM_NOTE };
}
const CUSUM_NOTE = 'Flags a shift for review only: not evidence of manipulation, and no rating input without #185.';

/**
 * Oracle profile for one consumer. Feeds come from stored priced_by edges via
 * feedsByAsset (#675) when a view is given; a consumer may read several.
 * input: { consumer_id, observations[] (facts keyed per feed as `${feed}:${key}` or plain key), updates {feed: [...]}, answers {feed: price}, market, failure_paths[] }
 */
export function oracleProfile(input, { as_of, max_age_ms = null, view = null, gate = null } = {}) {
  const refused = ratingObservations(input.observations);
  if (refused) return refused;
  const fp = failurePaths(input.failure_paths);
  if (!fp.ok) return fp;
  const feeds = view ? feedsByAsset(view)[input.consumer_id] || [] : [...(input.feeds || [])].sort();
  if (!feeds.length) return { ok: true, profile: { profile_version: PROFILE_VERSION, subject: { type: 'oracle_consumer', id: input.consumer_id }, as_of, state: 'withheld', reason: 'no current priced_by edge for this consumer', feeds: [] } };
  const perFeed = feeds.map((feed) => {
    const obs = (input.observations || []).filter((o) => o.feed === feed);
    const facts = {};
    for (const f of ORACLE_FACTS.filter((x) => !x.feasibility_note_only)) {
      const s = f.key === 'feed' ? { key: 'feed', state: 'value', value: feed, as_of: null, evidence: [{ evidence_id: 'priced_by edge', source: 'dependency view' }] } : factState(obs, f.key, { as_of, max_age_ms });
      facts[f.key] = { ...s, unit: f.unit, evidence_type: f.evidence_type, source_class: f.source_class, availability: f.availability };
    }
    const rule = facts.update_rule.state === 'value' ? facts.update_rule.value : null;
    const features = {
      feed_age: feedAge(input.updates?.[feed], rule, { as_of }),
      divergence: divergence(input.answers?.[feed], input.market),
    };
    const findings = [];
    if (facts.fallback.state === 'none') findings.push({ code: 'no_fallback', feed, note: 'the consumer has no fallback feed (a fact, not a rating)' });
    if (facts.circuit_breaker.state === 'none') findings.push({ code: 'no_circuit_breaker', feed, note: 'answers are not bounded by the consumer' });
    return { feed, state: profileState(facts, { gate }), facts, features, findings };
  });
  const profile = {
    profile_version: PROFILE_VERSION, subject: { type: 'oracle_consumer', id: input.consumer_id }, as_of,
    state: perFeed.some((f) => f.state === 'withheld') ? 'withheld' : perFeed.some((f) => f.state === 'draft') ? 'draft' : perFeed.every((f) => f.state === 'gate-passed') ? 'gate-passed' : 'facts-only',
    feeds: perFeed, failure_paths: fp.paths,
    note: 'Dated facts and features per feed, not a rating. The number of feeds or sources is reported, never used as a quality measure.',
  };
  profile.critical_findings = criticalFindings({ oracle: profile });
  return { ok: true, profile };
}

/* ---------- critical findings ---------- */

/**
 * Facts that qualify dependents' status rather than being blended into a
 * number: backing unreconciled, and a feed stale beyond its own update rule.
 * The mechanism that applies them to dependents is owned by #178 and #184.
 */
export function criticalFindings({ bridge = null, oracle = null } = {}) {
  const out = [];
  for (const b of bridge?.backing || []) {
    if (b.state === 'unreconciled') out.push({ code: 'backing_unreconciled', subject: bridge.subject.id, representation: b.asset_id, gap: b.gap,
      qualifies: 'dependents_status', blended: false, mechanism_owner: '#178, #184' });
  }
  for (const f of oracle?.feeds || []) {
    if (f.features.feed_age.state === 'stale_beyond_rule') out.push({ code: 'feed_stale_beyond_own_rule', subject: oracle.subject.id, feed: f.feed,
      overdue_seconds: f.features.feed_age.overdue_seconds, qualifies: 'dependents_status', blended: false, mechanism_owner: '#178, #184' });
  }
  return out;
}

/** Field names in any output that would read as a rating or probability (for the copy test). */
export const ratingFieldsIn = (obj) => checkNoRatingFields(obj);
