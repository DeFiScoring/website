// worker/lib/history/commercial-policy.js — who may sell which chain history (#1872, parent #1871)
// ----------------------------------------------------------------------------
// The Chain History API is a paid data feed. Nothing that was decided for other
// purposes speaks for it: not an approved scoring input (rating-source-modes),
// not a display licence (source-licences, #195), not the strict gateway record
// (#712, #785, #786). This module reads one record only,
// docs/decisions/commercial-history-rights.json, and refuses any other.
//
// A grant says what one component of one source allows on one chain. Owned
// nodes need grants too: for the client software and for the snapshot they
// were started from. Every right is its own answer:
//
//   paid_relay            answer a paying customer from this source
//   internal_company_use  the customer is a company and uses it internally
//   redistribution        the customer may pass it on to others
//   cache                 keep an answer for a short time
//   raw_history           keep the raw history
//   derived_index         build and serve indexes made from it
//   download              hand it over as a file
//
// Fail-closed: `unset`, a missing row, a date not reached or passed, a
// withdrawal, an unknown territory and an invalid record all refuse. Contract:
// docs/data-contracts/commercial-history-rights.md. Nothing deployed calls it.
// ----------------------------------------------------------------------------

export const SCHEMA = 'commercial-history-rights/1';
export const RIGHTS = Object.freeze(['paid_relay', 'internal_company_use', 'redistribution', 'cache', 'raw_history', 'derived_index', 'download']);
export const ANSWERS = Object.freeze(['unset', 'refused', 'permitted']);
/** What happens to stored data once a grant has ended. No answer allows serving it. */
export const AFTER_END = Object.freeze(['unset', 'delete', 'keep_internal']);
export const ENVIRONMENTS = Object.freeze(['sandbox', 'production']);
export const STORES = Object.freeze(['cache', 'raw_history', 'derived_index']);
/** What each class of source needs a grant for. */
export const COMPONENTS = Object.freeze({
  managed_gateway: Object.freeze(['service']),
  licensed_upstream: Object.freeze(['service']),
  owned_node: Object.freeze(['client', 'snapshot']),
  enrichment: Object.freeze(['service']),
});
/** What the customer does with the answer → the rights it needs besides paid_relay. */
export const TENANT_USES = Object.freeze({
  personal: Object.freeze([]),
  company_internal: Object.freeze(['internal_company_use']),
  customer_redistribution: Object.freeze(['redistribution']),
});
export const DELIVERIES = Object.freeze({ response: Object.freeze([]), download: Object.freeze(['download']) });
/** Data that does not come from the chain itself, so only an enrichment source can give it. */
export const ENRICHED_TYPES = Object.freeze(['token_metadata', 'address_label', 'price']);
export const CHAIN_TYPES = Object.freeze(['block', 'transaction', 'receipt', 'log', 'trace', 'state', 'transfer']);
export const RELEASE_REQUIREMENTS = Object.freeze(['service_terms', 'privacy', 'refunds', 'incidents', 'support', 'counsel_review']);

const GRANT_KEYS = new Set(['grant_id', 'version', 'covers_versions', 'source', 'component', 'chain', 'environments', 'methods', 'data_types',
  'territories', 'state', 'rights', 'retention_s', 'after_end', 'effective', 'expires', 'reviewer_role', 'reviewed_on', 'decision_ref']);
const RECORD_KEYS = new Set(['schema', 'issue', 'revision', 'status', 'approval', 'note', 'chains', 'sources', 'grants', 'release_requirements', 'questions']);
const REF = /^(#\d+|https:\/\/github\.com\/DeFiScoring\/website\/(issues|pull)\/\d+(#issuecomment-\d+)?)$/;
const ROLE = /^role:[a-z][a-z-]*$/;

const has = (o, k) => o !== null && typeof o === 'object' && Object.hasOwn(o, k);
const strings = (v) => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(s));
/** Unix ms of a real YYYY-MM-DD, else null. */
export function day(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(v + 'T00:00:00Z');
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v ? null : t;
}
const approvalOk = (a) => !!a && ROLE.test(a.by) && day(a.on) !== null && REF.test(a.reference);
const reviewed = (r) => ROLE.test(r.reviewer_role) && day(r.reviewed_on) !== null && REF.test(r.decision_ref);
const overlap = (a, b) => a.some((x) => b.includes(x));

/** Problems with the record (strings; [] when valid). One problem makes every decision a refusal. */
export function policyProblems(rec) {
  if (!rec || typeof rec !== 'object' || rec.schema !== SCHEMA) return ['not a commercial history record'];
  const p = [];
  for (const k of Object.keys(rec)) if (!RECORD_KEYS.has(k)) p.push(`unknown field ${k}`);
  if (rec.status !== 'proposed' && rec.status !== 'approved') p.push('status');
  if (rec.status === 'approved' ? !approvalOk(rec.approval) : rec.approval !== null) p.push('approval does not match the status');
  const chains = Array.isArray(rec.chains) ? rec.chains : [], sources = rec.sources && typeof rec.sources === 'object' ? rec.sources : {};
  if (!strings(chains)) p.push('chains');
  for (const [id, s] of Object.entries(sources)) if (!has(COMPONENTS, s?.class) || !Array.isArray(s.chains) || s.chains.some((c) => !chains.includes(c))) p.push(`source ${id}`);
  const grants = Array.isArray(rec.grants) ? rec.grants : [];
  if (!Array.isArray(rec.grants)) p.push('grants');
  const ids = new Set();
  for (const g of grants) {
    const at = `grant ${g?.grant_id}`;
    if (!g || typeof g !== 'object') { p.push('a grant is not an object'); continue; }
    for (const k of Object.keys(g)) if (!GRANT_KEYS.has(k)) p.push(`${at}: unknown field ${k}`);
    if (typeof g.grant_id !== 'string' || !g.grant_id || ids.has(g.grant_id)) p.push(`${at}: id missing or used twice`);
    ids.add(g.grant_id);
    const src = has(sources, g.source) ? sources[g.source] : null;
    if (!src || !(COMPONENTS[src.class] || []).includes(g.component) || !(src.chains || []).includes(g.chain)) p.push(`${at}: source, component or chain`);
    if (!Number.isSafeInteger(g.version) || g.version < 1) p.push(`${at}: version`);
    if (!Array.isArray(g.covers_versions) || g.covers_versions.some((v) => !Number.isSafeInteger(v) || v < 1 || v >= g.version)) p.push(`${at}: covers_versions`);
    if (!['unset', 'active', 'withdrawn'].includes(g.state)) p.push(`${at}: state`);
    const answers = RIGHTS.map((r) => (has(g.rights, r) ? g.rights[r] : undefined));
    if (!g.rights || Object.keys(g.rights).length !== RIGHTS.length || answers.some((a) => !ANSWERS.includes(a))) p.push(`${at}: every right needs one answer`);
    if (!AFTER_END.includes(g.after_end)) p.push(`${at}: after_end`);
    const keep = STORES.map((s) => (has(g.retention_s, s) ? g.retention_s[s] : undefined));
    if (keep.some((v) => v !== null && v !== 'term' && !(Number.isSafeInteger(v) && v > 0))) p.push(`${at}: retention_s`);
    if (g.state === 'unset') {
      if (answers.some((a) => a !== 'unset') || g.after_end !== 'unset') p.push(`${at}: answered while unset`);
      continue;
    }
    for (const k of ['methods', 'data_types', 'territories', 'environments']) if (!strings(g[k])) p.push(`${at}: ${k}`);
    if (Array.isArray(g.environments) && g.environments.some((e) => !ENVIRONMENTS.includes(e))) p.push(`${at}: environments`);
    const types = src?.class === 'enrichment' ? ENRICHED_TYPES : CHAIN_TYPES;
    if (Array.isArray(g.data_types) && g.data_types.some((t) => !types.includes(t))) p.push(`${at}: data_types`);
    if (Array.isArray(g.territories) && g.territories.some((t) => t !== 'worldwide' && !/^[A-Z]{2}$/.test(t))) p.push(`${at}: territories`);
    if (!reviewed(g)) p.push(`${at}: no reviewer role, date or decision link`);
    const from = day(g.effective), to = day(g.expires);
    if (from === null || to === null || to <= from) p.push(`${at}: needs an effective and a later expiry date`);
    STORES.forEach((s, i) => { if (g.rights?.[s] === 'permitted' && (keep[i] === null || keep[i] === undefined)) p.push(`${at}: ${s} is permitted without a retention`); });
  }
  // Two rows that answer the same question could disagree.
  const live = grants.filter((g) => g && g.state !== 'unset' && ['methods', 'data_types', 'environments'].every((k) => Array.isArray(g[k])));
  live.forEach((a, i) => live.slice(i + 1).forEach((b) => {
    if (a.source === b.source && a.component === b.component && a.chain === b.chain && ['methods', 'data_types', 'environments'].every((k) => overlap(a[k], b[k]))) p.push(`grants ${a.grant_id} and ${b.grant_id} overlap`);
  }));
  const reqs = Array.isArray(rec.release_requirements) ? rec.release_requirements : [];
  if (reqs.length !== RELEASE_REQUIREMENTS.length || RELEASE_REQUIREMENTS.some((id) => reqs.filter((r) => r?.id === id).length !== 1)) p.push('release_requirements');
  for (const r of reqs) if (!['unset', 'passed', 'refused'].includes(r?.state) || (r.state === 'passed' && (!reviewed(r) || day(r.expires) === null))) p.push(`release requirement ${r?.id}`);
  return p;
}

const no = (reason, detail = {}) => Object.freeze({ permitted: false, reason, grants: Object.freeze([]), ...detail });

/** Whether one grant is in force at `now`, and why not. */
function grantState(g, now) {
  if (g.state !== 'active') return g.state === 'withdrawn' ? 'grant_withdrawn' : 'rights_unset';
  if (day(g.reviewed_on) > now) return 'grant_reviewed_in_future';
  if (now < day(g.effective)) return 'grant_not_started';
  return now >= day(g.expires) ? 'grant_expired' : null;
}

/** The grant for one component of one part, or the reason there is none. */
function findGrant(rec, part, component, chain, environment) {
  let rows = rec.grants.filter((g) => g.source === part.source && g.component === component && g.chain === chain);
  if (!rows.length) return { reason: 'grant_missing' };
  if (rows.every((g) => g.state === 'unset')) return { reason: 'rights_unset' };
  rows = rows.filter((g) => g.state !== 'unset');
  const steps = [
    ['environments', environment, rows.every((g) => g.environments.join() === 'sandbox') ? 'sandbox_only' : 'environment_not_granted'],
    ['methods', part.method, 'method_not_granted'],
    ['data_types', part.data_type, 'data_type_not_granted'],
  ];
  for (const [key, want, reason] of steps) {
    rows = rows.filter((g) => g[key].includes(want));
    if (!rows.length) return { reason };
  }
  return { grant: rows[0] };
}

/**
 * May this answer be given? request = { environment, chain, tenant_use,
 * territory, delivery, parts: [{ source, method, data_type }], store }.
 * An answer made from several sources needs every one of them. `store` names
 * where the data was or will be kept (cache, raw_history, derived_index), or null.
 * Returns { permitted, reason, grants: [{ grant_id, version }], until, max_age_s }.
 */
export function historyDecision(rec, request, now) {
  if (!Number.isSafeInteger(now)) return no('time_unknown');
  if (policyProblems(rec).length) return no('policy_invalid');
  if (rec.status !== 'approved' || day(rec.approval.on) > now) return no('policy_not_approved');
  const q = request || {};
  if (!ENVIRONMENTS.includes(q.environment)) return no('environment_unknown');
  if (!rec.chains.includes(q.chain)) return no('chain_unknown');
  if (!has(TENANT_USES, q.tenant_use)) return no('tenant_use_unknown');
  if (!has(DELIVERIES, q.delivery)) return no('delivery_unknown');
  if (typeof q.territory !== 'string' || !/^[A-Z]{2}$/.test(q.territory)) return no('territory_unknown');
  if (q.store != null && !STORES.includes(q.store)) return no('store_unknown');
  if (!Array.isArray(q.parts) || !q.parts.length) return no('source_unknown');
  if (q.environment === 'production') {
    const open = rec.release_requirements.find((r) => r.state !== 'passed' || now < day(r.reviewed_on) || now >= day(r.expires));
    if (open) return no('release_requirement_open', { requirement: open.id });
  }
  const needed = ['paid_relay', ...TENANT_USES[q.tenant_use], ...DELIVERIES[q.delivery], ...(q.store ? [q.store] : [])];
  const grants = [];
  let until = Infinity, maxAge = Infinity;
  for (const part of q.parts) {
    const src = has(rec.sources, part?.source) ? rec.sources[part.source] : null;
    if (!src) return no('source_unknown');
    const at = { source: part.source };
    if (!src.chains.includes(q.chain)) return no('chain_not_offered', at);
    if ((src.class === 'enrichment') !== ENRICHED_TYPES.includes(part.data_type)) return no('data_type_from_wrong_source', at);
    for (const component of COMPONENTS[src.class]) {
      const where = { ...at, component };
      const { grant, reason } = findGrant(rec, part, component, q.chain, q.environment);
      if (!grant) return no(reason, where);
      const ended = grantState(grant, now);
      if (ended) return no(ended, where);
      if (!grant.territories.includes('worldwide') && !grant.territories.includes(q.territory)) return no('territory_not_granted', where);
      const missing = needed.find((r) => grant.rights[r] !== 'permitted');
      if (missing) return no(`${missing}_${grant.rights[missing]}`, where);
      if (q.store && grant.retention_s[q.store] !== 'term') maxAge = Math.min(maxAge, grant.retention_s[q.store]);
      until = Math.min(until, day(grant.expires));
      if (!grants.some((g) => g.grant_id === grant.grant_id)) grants.push(Object.freeze({ grant_id: grant.grant_id, version: grant.version }));
    }
  }
  return Object.freeze({ permitted: true, reason: null, grants: Object.freeze(grants), until, max_age_s: maxAge === Infinity ? null : maxAge });
}

/**
 * May a stored thing be served for `request`? artifact = { store, environment, chain,
 * parts, grants, stored_at }: a cache entry, a raw history generation or an index
 * generation. It needs the present rights, the grant versions it was made
 * under (or a version that says it covers them), and its age within the retention.
 */
export function storedDecision(rec, artifact, request, now) {
  const a = artifact || {};
  if (!STORES.includes(a.store) || !Array.isArray(a.parts) || !Array.isArray(a.grants) || !Number.isSafeInteger(a.stored_at)) return no('provenance_missing');
  if (a.chain !== request?.chain || a.environment !== request?.environment) return no('stored_for_something_else');
  const d = historyDecision(rec, { ...request, parts: a.parts, store: a.store }, now);
  if (!d.permitted) return d;
  for (const g of d.grants) {
    const made = a.grants.filter((x) => x?.grant_id === g.grant_id);
    if (made.length !== 1) return no('provenance_missing', { grant_id: g.grant_id });
    const row = rec.grants.find((x) => x.grant_id === g.grant_id);
    if (made[0].version !== g.version && !row.covers_versions.includes(made[0].version)) return no('grant_version_changed', { grant_id: g.grant_id });
    if (made[0].version === g.version && a.stored_at < day(row.effective)) return no('stored_before_grant', { grant_id: g.grant_id });
  }
  // A grant that the present decision does not know was part of it: what it covered is unknown.
  if (a.grants.some((x) => !d.grants.some((g) => g.grant_id === x?.grant_id))) return no('provenance_mismatch');
  const age = now - a.stored_at;
  if (age < 0) return no('stored_in_future');
  if (d.max_age_s !== null && age >= d.max_age_s * 1000) return no('retention_passed');
  return d;
}

/**
 * Which stored generations may stay published, for a catalogue of artifacts
 * with an `id`. Use it both to take generations down and before one is
 * published again. `request` is the widest use the publication offers.
 */
export function generationReview(rec, artifacts, request, now) {
  return artifacts.map((a) => {
    const d = storedDecision(rec, a, { ...request, chain: a?.chain, environment: a?.environment }, now);
    return Object.freeze({ id: a?.id ?? null, publishable: d.permitted, reason: d.reason, disposal: disposal(rec, a, now) });
  });
}

/**
 * What to do with a stored thing: keep, delete, keep_internal or hold. `hold`
 * means: never serve it and do not destroy it either, because nobody decided.
 */
export function disposal(rec, artifact, now) {
  const made = artifact?.grants;
  if (!Number.isSafeInteger(now) || policyProblems(rec).length || !Array.isArray(made) || !made.length) return 'hold';
  const answers = made.map((m) => {
    const g = rec.grants.find((x) => x.grant_id === m?.grant_id);
    if (!g || g.state === 'unset') return 'unset';
    const ended = grantState(g, now);
    if (!ended) {
      if (m.version !== g.version && !g.covers_versions.includes(m.version)) return 'unset'; // the terms it was made under are gone
      if (m.version === g.version && artifact.stored_at < day(g.effective)) return 'unset'; // it cannot have been made under them
      const keep = g.retention_s[artifact.store], age = now - artifact.stored_at;
      if (g.rights[artifact.store] !== 'permitted' || !Number.isFinite(age)) return 'unset';
      return keep !== 'term' && age >= keep * 1000 ? 'delete' : 'keep';
    }
    return ended === 'grant_expired' || ended === 'grant_withdrawn' ? g.after_end : 'unset';
  });
  if (answers.includes('delete')) return 'delete';
  if (answers.includes('unset')) return 'hold';
  return answers.includes('keep_internal') ? 'keep_internal' : 'keep';
}
