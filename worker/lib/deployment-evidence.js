// worker/lib/deployment-evidence.js
// ----------------------------------------------------------------------------
// Deployment-level control and audit evidence for protocols (#506).
// Contract: docs/data-contracts/deployment-evidence.md (DEPLOYMENT_EVIDENCE_VERSION).
//
// Pure functions only: no I/O, no storage, no network. Records describe what a
// named source reported about a protocol's deployed contracts on a date:
//
//   ProtocolDeployment   one contract of a protocol (prt_) on one chain
//   ControlObservation   a dated observation of one control facet
//   SignerIndependence   a reviewed statement, never computed
//   AuditRecord          a typed #184 evidence item about a stated scope
//   BugBounty            a dated fact about a bounty programme
//
// Rules held here:
//  - `unknown` is an explicit value, never false, zero or null. `none`
//    (verified absent) and `unknown` (not assessed) never merge.
//  - Proxy pattern `unknown` is distinct from `not_a_proxy`.
//  - Audit correspondence `matches` needs a recorded basis.
//  - Nothing here counts audits or turns an audit into a score. An audit is
//    dated evidence about a stated scope (AUDIT_COUNT_RULE).
//  - Unset limits (staleness) are recorded as unknown, never defaulted.
//  - A #508 control event closes the matching fact and reopens it from the
//    event (`closes_prior`); a changed implementation closes the deployment
//    record and reopens it with the new implementation and an unknown commit.
//    An event never sets a fact it cannot read (role changes reopen as
//    unknown), and pause, timelock and oracle events change no #506 fact.
// ----------------------------------------------------------------------------

import { isCanonicalId } from './ids.js';
import { TYPE_NAMES as EVIDENCE_TYPE_NAMES } from './evidence.js';

export const DEPLOYMENT_EVIDENCE_VERSION = '1.1.0';

/** The explicit unknown value. Never `false`, `0`, `''` or a missing key. */
export const UNKNOWN = 'unknown';

export const VALUE_STATES = Object.freeze(['value', 'none', 'unknown']);
/** Derived per-fact states: the three stored states plus two computed ones. */
export const FACT_STATES = Object.freeze(['value', 'none', 'unknown', 'stale', 'conflicting']);

export const PROXY_PATTERNS = Object.freeze(['not_a_proxy', 'eip1967', 'transparent', 'uups', 'beacon', 'diamond', 'custom', 'unknown']);
export const DEPLOYMENT_STATES = Object.freeze(['resolved', 'proxy-unresolved', 'tombstoned']);
export const SOURCE_VERIFICATION_STATES = Object.freeze(['verified_exact', 'verified_partial', 'not_verified', 'unknown']);

/** Control facets per deployment; unit and value type of a `value` observation. */
export const CONTROL_FACETS = Object.freeze({
  upgrade_authority:     { type: 'holder', unit: 'holder reference (address or role) with holder_type' },
  admin_role:            { type: 'holder', unit: 'holder reference (address or role) with holder_type' },
  multisig_threshold:    { type: 'integer', unit: 'signatures required' },
  signer_count:          { type: 'integer', unit: 'signers' },
  timelock_delay:        { type: 'integer', unit: 'seconds' },
  pause_power:           { type: 'holder', unit: 'holder reference (address or role) with holder_type' },
  emergency_power:       { type: 'holder', unit: 'holder reference (address or role) with holder_type' },
});
export const CONTROL_FACET_NAMES = Object.freeze(Object.keys(CONTROL_FACETS));
export const HOLDER_TYPES = Object.freeze(['eoa', 'multisig', 'governance', 'timelock', 'contract', 'unknown']);

export const CORRESPONDENCE_STATES = Object.freeze(['matches', 'changed-since', 'not-stated', 'not-assessed']);
export const REMEDIATION_STATES = Object.freeze(['all_resolved_per_report', 'partially_resolved_per_report', 'unresolved_per_report', 'unknown']);
export const BOUNTY_STATES = VALUE_STATES;

/** The rule class cards cite (#506). */
export const AUDIT_COUNT_RULE = 'The number of audits never improves a rating and is never an input to any score, band or factor.';

/** Fixed copy carried by every audit or scanner-derived item. */
export const LIMITATION_STATEMENT =
  'An audit or tool result covers the stated scope at the stated version only. It does not show that a protocol is safe, ' +
  'that the deployed code matches what was reviewed, or that parts outside the scope were reviewed.';

/**
 * Hosts named in the #505/#506/#507 primary-source evidence with no publication
 * right found. A record may not rest on them until #195 records a licence;
 * they may only point a reviewer to primary evidence (role 'pointer').
 */
export const NOT_ADMITTED_HOSTS = Object.freeze([
  'immunefi.com', 'defillama.com', 'api.llama.fi', 'rekt.news', 'hacked.slowmist.io',
  'thegraph.com', 'gateway.thegraph.com', 'api.v3.aave.com',
]);

/** Source classes for evidence fields: the #194 evidence types. */
export const SOURCE_CLASSES = EVIDENCE_TYPE_NAMES;

/**
 * Field specification: every field has type, unit, source class and its
 * explicit unknown value. The contract doc's field tables list exactly these
 * (test/deployment-evidence.mjs compares them).
 */
export const FIELD_SPECS = Object.freeze({
  ProtocolDeployment: {
    protocol_id:            { type: 'prt_ id', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    chain_id:               { type: 'CAIP-2 string', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    address:                { type: 'address (lower-case 0x for eip155)', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    deployment_id:          { type: 'dep_ id or null', unit: 'none', source_class: 'curated_research', unknown: 'null = the contract is not a registry asset deployment' },
    role_label:             { type: 'string', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    proxy_pattern:          { type: 'enum PROXY_PATTERNS', unit: 'none', source_class: 'chain_state', unknown: "'unknown' (distinct from 'not_a_proxy')" },
    implementation_address: { type: 'address', unit: 'none', source_class: 'chain_state', unknown: "'unknown'; 'not_applicable' when proxy_pattern = not_a_proxy" },
    implementation_code_hash: { type: 'hex string', unit: 'keccak-256 of runtime code', source_class: 'chain_state', unknown: "'unknown'" },
    implementation_commit:  { type: 'git commit (7-40 hex)', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    implementation_changed_at: { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'chain_state', unknown: "'unknown'" },
    source_verification:    { type: '{ state: enum SOURCE_VERIFICATION_STATES, named_source }', unit: 'none', source_class: 'chain_index', unknown: "state 'unknown'" },
    state:                  { type: 'enum DEPLOYMENT_STATES', unit: 'none', source_class: 'derived', unknown: "'proxy-unresolved' when a proxy's implementation is unknown" },
    as_of:                  { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'derived', unknown: 'required; record rejected' },
    source_ref:             { type: 'string (register entry or locator)', unit: 'none', source_class: 'derived', unknown: 'required; record rejected' },
  },
  ControlObservation: {
    protocol_id:  { type: 'prt_ id', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    chain_id:     { type: 'CAIP-2 string', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    address:      { type: 'address', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    facet:        { type: 'enum CONTROL_FACET_NAMES', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    value_state:  { type: "enum 'value' | 'none' | 'unknown'", unit: 'none', source_class: 'derived', unknown: "'unknown'" },
    value:        { type: 'per facet (CONTROL_FACETS)', unit: 'per facet (seconds, signatures, signers, holder reference)', source_class: 'chain_state', unknown: "null only when value_state is 'none' or 'unknown'" },
    holder_type:  { type: 'enum HOLDER_TYPES', unit: 'none', source_class: 'chain_state', unknown: "'unknown'" },
    observed_at:  { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'derived', unknown: 'required; record rejected' },
    recorded_at:  { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'derived', unknown: 'required; record rejected' },
    source_class: { type: 'enum #194 evidence type', unit: 'none', source_class: 'derived', unknown: 'required; record rejected' },
    source_ref:   { type: 'string', unit: 'none', source_class: 'derived', unknown: 'required; record rejected' },
    closes_prior: { type: 'boolean', unit: 'none', source_class: 'derived', unknown: 'false (absent = false): the observation does not close earlier ones' },
  },
  SignerIndependence: {
    statement:   { type: 'string', unit: 'none', source_class: 'curated_research', unknown: "no statement = 'unknown'" },
    reviewer:    { type: 'string', unit: 'none', source_class: 'curated_research', unknown: 'required; statement rejected' },
    reviewed_at: { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'curated_research', unknown: 'required; statement rejected' },
    source_ref:  { type: 'string', unit: 'none', source_class: 'curated_research', unknown: 'required; statement rejected' },
  },
  AuditRecord: {
    protocol_id:          { type: 'prt_ id', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    auditor:              { type: 'string', unit: 'none', source_class: 'issuer_disclosure', unknown: 'required; record rejected' },
    report_ref:           { type: 'string (locator)', unit: 'none', source_class: 'issuer_disclosure', unknown: 'required; record rejected' },
    report_sha256:        { type: '64 hex or unknown', unit: 'SHA-256 of the report file', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    report_date:          { type: 'ISO-8601 date', unit: 'UTC date', source_class: 'issuer_disclosure', unknown: 'required; record rejected' },
    scope_as_stated:      { type: 'string', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    not_reviewed_as_stated: { type: 'string', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    audited_commit:       { type: 'git commit (7-40 hex) | not-stated | unknown', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown' (report not read); 'not-stated' (report read, names none)" },
    unresolved_findings:  { type: 'integer or unknown', unit: 'findings', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    remediation_status:   { type: 'enum REMEDIATION_STATES', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    correspondence:       { type: 'enum CORRESPONDENCE_STATES', unit: 'none', source_class: 'derived', unknown: "'not-assessed'" },
    correspondence_basis: { type: '{ deployment, implementation_commit | implementation_code_hash, as_of, source_ref } or null', unit: 'none', source_class: 'chain_state', unknown: 'null (then correspondence cannot be matches)' },
    verified_at:          { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'curated_research', unknown: "'unknown'" },
    source_ref:           { type: 'string', unit: 'none', source_class: 'derived', unknown: 'required; record rejected' },
  },
  BugBounty: {
    protocol_id:      { type: 'prt_ id', unit: 'none', source_class: 'curated_research', unknown: 'required; record rejected' },
    state:            { type: "enum 'value' | 'none' | 'unknown'", unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    programme_ref:    { type: 'string', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    scope_as_stated:  { type: 'string', unit: 'none', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    max_award_as_stated: { type: '{ amount: decimal string, currency } or unknown', unit: 'currency stated by the programme', source_class: 'issuer_disclosure', unknown: "'unknown'" },
    observed_at:      { type: 'ISO-8601 date-time', unit: 'UTC', source_class: 'derived', unknown: 'required; record rejected' },
    source_ref:       { type: 'string', unit: 'none', source_class: 'derived', unknown: 'required; record rejected' },
  },
});

// ── helpers ─────────────────────────────────────────────────────────────────

const CHAIN_RE = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z)?$/;

const isDate = (s) => typeof s === 'string' && DATE_RE.test(s) && Number.isFinite(Date.parse(s));
const ms = (s) => Date.parse(s);
const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;

function validAddress(chain, addr) {
  if (typeof addr !== 'string') return false;
  return chain.startsWith('eip155:') ? EVM_ADDR_RE.test(addr) : addr.length > 0;
}

/** Host of a source locator, or null. Never fetches. */
export function sourceHost(ref) {
  if (typeof ref !== 'string') return null;
  const m = /^https?:\/\/([^/:?#]+)/i.exec(ref.trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * Admission of a source reference under #195. A not-admitted host may only be
 * a pointer for a reviewer; evidence must rest on something else.
 */
export function sourceAdmission(ref, { role = 'evidence' } = {}) {
  const h = sourceHost(ref);
  const listed = h && NOT_ADMITTED_HOSTS.some((x) => h === x || h.endsWith('.' + x));
  if (!listed) return { admitted: true };
  return role === 'pointer' ? { admitted: true, pointer_only: true, host: h } : { admitted: false, reason: 'source_not_admitted_195', host: h };
}

function commonProblems(r, p, { requireSource = true } = {}) {
  if (!isCanonicalId(r?.protocol_id, 'protocol')) p.push('protocol_id_not_prt');
  if (requireSource) {
    if (!nonEmpty(r?.source_ref)) p.push('source_ref_missing');
    else if (!sourceAdmission(r.source_ref).admitted) p.push('source_not_admitted_195');
  }
}

function deploymentKeyProblems(r, p) {
  if (typeof r?.chain_id !== 'string' || !CHAIN_RE.test(r.chain_id)) p.push('chain_id_not_caip2');
  else if (!validAddress(r.chain_id, r.address)) p.push('address_invalid');
}

// ── ProtocolDeployment ──────────────────────────────────────────────────────

/** Derive the per-deployment state from the record. */
export function deploymentState(d) {
  if (d?.tombstoned_at) return 'tombstoned';
  if (d?.proxy_pattern === 'unknown') return 'proxy-unresolved';
  if (d?.proxy_pattern !== 'not_a_proxy' && (d?.implementation_address === UNKNOWN || d?.implementation_address == null)) return 'proxy-unresolved';
  return 'resolved';
}

export function validateDeployment(d) {
  const p = [];
  commonProblems(d, p);
  deploymentKeyProblems(d, p);
  if (d?.deployment_id != null && !isCanonicalId(d.deployment_id, 'deployment')) p.push('deployment_id_not_dep');
  if (!PROXY_PATTERNS.includes(d?.proxy_pattern)) p.push('proxy_pattern_invalid');
  if (!nonEmpty(d?.role_label)) p.push('role_label_missing');
  if (d?.proxy_pattern === 'not_a_proxy') {
    if (d.implementation_address !== 'not_applicable') p.push('implementation_must_be_not_applicable_for_non_proxy');
  } else if (PROXY_PATTERNS.includes(d?.proxy_pattern)) {
    const ia = d.implementation_address;
    if (ia !== UNKNOWN && !validAddress(d.chain_id || '', ia)) p.push('implementation_address_invalid');
  }
  if (!(d?.implementation_code_hash === UNKNOWN || (typeof d?.implementation_code_hash === 'string' && HEX64_RE.test(d.implementation_code_hash)))) p.push('implementation_code_hash_invalid');
  if (!(d?.implementation_commit === UNKNOWN || (typeof d?.implementation_commit === 'string' && COMMIT_RE.test(d.implementation_commit)))) p.push('implementation_commit_invalid');
  if (!(d?.implementation_changed_at === UNKNOWN || isDate(d?.implementation_changed_at))) p.push('implementation_changed_at_invalid');
  const sv = d?.source_verification;
  if (!sv || !SOURCE_VERIFICATION_STATES.includes(sv.state)) p.push('source_verification_invalid');
  else if (sv.state !== UNKNOWN && !nonEmpty(sv.named_source)) p.push('source_verification_unnamed');
  if (!isDate(d?.as_of)) p.push('as_of_missing');
  if (d?.state != null && d.state !== deploymentState(d)) p.push('state_inconsistent');
  for (const k of ['proxy_pattern', 'implementation_address', 'implementation_code_hash', 'implementation_commit', 'implementation_changed_at']) {
    if (d && (d[k] === false || d[k] === 0 || d[k] === '' || d[k] === null)) p.push(`unknown_not_explicit:${k}`);
  }
  return { ok: p.length === 0, problems: p };
}

// ── ControlObservation ──────────────────────────────────────────────────────

export function validateControlObservation(o) {
  const p = [];
  commonProblems(o, p);
  deploymentKeyProblems(o, p);
  const spec = CONTROL_FACETS[o?.facet];
  if (!spec) p.push('facet_unknown');
  if (!VALUE_STATES.includes(o?.value_state)) p.push('value_state_invalid');
  if (!EVIDENCE_TYPE_NAMES.includes(o?.source_class)) p.push('source_class_invalid');
  if (!isDate(o?.observed_at)) p.push('observed_at_missing');
  if (!isDate(o?.recorded_at)) p.push('recorded_at_missing');
  else if (isDate(o?.observed_at) && ms(o.recorded_at) < ms(o.observed_at)) p.push('recorded_before_observed');
  if (o?.value_state === 'value') {
    if (o.value === null || o.value === undefined) p.push('value_missing');
    else if (spec?.type === 'integer' && !(Number.isInteger(o.value) && o.value >= 0)) p.push('value_not_integer');
    else if (spec?.type === 'holder' && (!nonEmpty(o.value) || !HOLDER_TYPES.includes(o.holder_type))) p.push('holder_invalid');
    if (o.facet === 'multisig_threshold' && o.holder_type !== undefined && o.holder_type !== 'multisig') p.push('threshold_needs_multisig_holder');
  } else if (o?.value_state === 'none' || o?.value_state === 'unknown') {
    if (o.value !== null && o.value !== undefined) p.push('value_present_without_value_state');
  }
  if (o && 'closes_prior' in o && typeof o.closes_prior !== 'boolean') p.push('closes_prior_not_boolean');
  if ('signer_independence' in (o || {}) || 'independent_signers' in (o || {})) p.push('signer_independence_not_an_observation');
  return { ok: p.length === 0, problems: p };
}

/**
 * Signer independence is a reviewed statement with reviewer and date. It is
 * never computed from signer_count, threshold or addresses.
 */
export function validateSignerIndependence(s) {
  const p = [];
  if (!nonEmpty(s?.statement)) p.push('statement_missing');
  if (!nonEmpty(s?.reviewer)) p.push('reviewer_missing');
  if (!isDate(s?.reviewed_at)) p.push('reviewed_at_missing');
  if (!nonEmpty(s?.source_ref)) p.push('source_ref_missing');
  if (s && ('computed' in s || 'derived_from' in s || typeof s.statement === 'boolean' || typeof s.statement === 'number')) p.push('signer_independence_must_not_be_computed');
  return { ok: p.length === 0, problems: p };
}

/**
 * Reduce dated observations of one facet on one deployment to a fact state.
 *   as_of        only observations recorded at or before it are visible
 *   max_age_ms   staleness limit; null (unset) leaves freshness 'unknown'
 * Each source's latest visible observation is its current view. Observations
 * with value_state 'unknown' never turn a fact into 'none' or a value; 'none'
 * and a value from different sources are 'conflicting'. An observation with
 * `closes_prior: true` closes every visible observation observed before it,
 * whatever its source (a later read of the chain supersedes an older view).
 */
export function controlState(observations, { as_of, max_age_ms = null } = {}) {
  if (!isDate(as_of)) throw new TypeError('controlState needs an as_of date');
  const t = ms(as_of);
  let visible = (observations || []).filter((o) => isDate(o.recorded_at) && ms(o.recorded_at) <= t && isDate(o.observed_at) && ms(o.observed_at) <= t);
  if (!visible.length) return { state: 'unknown', reason: 'not_assessed', as_of, freshness: UNKNOWN, sources: [] };
  // A closing observation (a #508 control event) ends every view observed before it, from any source.
  const closedBefore = visible.filter((o) => o.closes_prior === true).reduce((m, o) => Math.max(m, ms(o.observed_at)), -Infinity);
  if (closedBefore > -Infinity) visible = visible.filter((o) => ms(o.observed_at) >= closedBefore);
  const sig = (o) => (o.value_state === 'value' ? `value:${JSON.stringify(o.value)}:${o.holder_type ?? ''}` : o.value_state);
  const latestBySource = new Map();
  const tied = new Set();
  for (const o of visible) {
    const cur = latestBySource.get(o.source_ref);
    if (!cur || ms(o.observed_at) > ms(cur.observed_at) || (ms(o.observed_at) === ms(cur.observed_at) && ms(o.recorded_at) > ms(cur.recorded_at))) { latestBySource.set(o.source_ref, o); tied.delete(o.source_ref); }
    // Two different readings from one source at the same time: arrival order must not pick one.
    else if (ms(o.observed_at) === ms(cur.observed_at) && ms(o.recorded_at) === ms(cur.recorded_at) && sig(o) !== sig(cur)) tied.add(o.source_ref);
  }
  const views = [...latestBySource.values()];
  if (tied.size) return { state: 'conflicting', reason: 'source_disagrees_with_itself', as_of, freshness: UNKNOWN, sources: [...latestBySource.keys()].sort().map((source_ref) => ({ source_ref })) };
  const informative = views.filter((o) => o.value_state !== 'unknown');
  const sources = views.map((o) => ({ source_ref: o.source_ref, value_state: o.value_state, observed_at: o.observed_at })).sort((a, b) => a.source_ref.localeCompare(b.source_ref));
  if (!informative.length) return { state: 'unknown', reason: 'sources_report_unknown', as_of, freshness: UNKNOWN, sources };
  const distinct = new Set(informative.map(sig));
  if (distinct.size > 1) return { state: 'conflicting', reason: 'sources_disagree', as_of, freshness: UNKNOWN, sources };
  const newest = informative.reduce((a, b) => (ms(b.observed_at) > ms(a.observed_at) ? b : a));
  const base = { as_of, observed_at: newest.observed_at, source_refs: informative.map((o) => o.source_ref).sort(), sources };
  let freshness = UNKNOWN;
  if (max_age_ms !== null && max_age_ms !== undefined) {
    if (!(Number.isFinite(max_age_ms) && max_age_ms > 0)) throw new TypeError('max_age_ms must be a positive number or null (unset)');
    freshness = t - ms(newest.observed_at) > max_age_ms ? 'stale' : 'fresh';
  }
  if (freshness === 'stale') return { state: 'stale', last_state: newest.value_state, ...(newest.value_state === 'value' ? { last_value: newest.value } : {}), ...base, freshness };
  if (newest.value_state === 'none') return { state: 'none', ...base, freshness };
  return { state: 'value', value: newest.value, ...(newest.holder_type ? { holder_type: newest.holder_type } : {}), ...base, freshness };
}

// ── AuditRecord ─────────────────────────────────────────────────────────────

export function validateAuditRecord(a) {
  const p = [];
  commonProblems(a, p);
  if (!nonEmpty(a?.auditor)) p.push('auditor_missing');
  if (!nonEmpty(a?.report_ref)) p.push('report_ref_missing');
  if (!(a?.report_sha256 === UNKNOWN || (typeof a?.report_sha256 === 'string' && HEX64_RE.test(a.report_sha256)))) p.push('report_sha256_invalid');
  if (!isDate(a?.report_date)) p.push('report_date_missing');
  if (!nonEmpty(a?.scope_as_stated)) p.push('scope_as_stated_missing');
  if (!nonEmpty(a?.not_reviewed_as_stated)) p.push('not_reviewed_as_stated_missing');
  const c = a?.audited_commit;
  if (!(c === UNKNOWN || c === 'not-stated' || (typeof c === 'string' && COMMIT_RE.test(c)))) p.push('audited_commit_invalid');
  if (!(a?.unresolved_findings === UNKNOWN || (Number.isInteger(a?.unresolved_findings) && a.unresolved_findings >= 0))) p.push('unresolved_findings_invalid');
  if (!REMEDIATION_STATES.includes(a?.remediation_status)) p.push('remediation_status_invalid');
  if (!CORRESPONDENCE_STATES.includes(a?.correspondence)) p.push('correspondence_invalid');
  if (a?.correspondence === 'matches' && !basisProblems(a.correspondence_basis).ok) p.push('matches_without_basis');
  if (a?.correspondence === 'changed-since' && !a.correspondence_basis) p.push('changed_since_without_basis');
  if (a?.correspondence === 'not-stated' && c !== 'not-stated') p.push('not_stated_but_commit_recorded');
  if (!(a?.verified_at === UNKNOWN || isDate(a?.verified_at))) p.push('verified_at_invalid');
  for (const k of Object.keys(a || {})) if (/score|rating|weight|points/i.test(k)) p.push(`audit_record_carries_score:${k}`);
  return { ok: p.length === 0, problems: p };
}

function basisProblems(b) {
  const p = [];
  if (!b || typeof b !== 'object') return { ok: false, problems: ['basis_missing'] };
  if (!(COMMIT_RE.test(b.implementation_commit || '') || HEX64_RE.test(b.implementation_code_hash || ''))) p.push('basis_needs_commit_or_code_hash');
  if (!isDate(b.as_of)) p.push('basis_as_of_missing');
  if (!nonEmpty(b.source_ref)) p.push('basis_source_missing');
  return { ok: p.length === 0, problems: p };
}

/**
 * Correspondence of an audit to the current deployed implementation.
 *   not-stated    the report was read and names no commit or version
 *   not-assessed  the report was not read for a commit, or no deployed
 *                 implementation evidence exists
 *   changed-since the implementation changed after the report date, or the
 *                 deployed commit differs from the audited one
 *   matches       deployed commit equals the audited commit, with as-of and
 *                 source recorded as the basis
 */
export function correspondence(audit, deployment) {
  const commit = audit?.audited_commit;
  if (commit === 'not-stated') return { state: 'not-stated', basis: null };
  if (commit === UNKNOWN || commit == null) return { state: 'not-assessed', basis: null, reason: 'audited_commit_unknown' };
  if (!deployment || deploymentState(deployment) !== 'resolved') return { state: 'not-assessed', basis: null, reason: 'deployment_not_resolved' };
  const dc = deployment.implementation_commit;
  // An abbreviated commit names the same commit (seven characters or more, as Git prints it).
  const same = typeof dc === 'string' && dc !== UNKNOWN && commit.length >= 7 && dc.length >= 7 && (dc.startsWith(commit) || commit.startsWith(dc));
  const basisCommon = { chain_id: deployment.chain_id, address: deployment.address, as_of: deployment.as_of, source_ref: deployment.source_ref };
  if (isDate(deployment.implementation_changed_at) && isDate(audit.report_date) && ms(deployment.implementation_changed_at) > ms(audit.report_date)
    && !same) {
    return { state: 'changed-since', basis: { ...basisCommon, implementation_changed_at: deployment.implementation_changed_at, implementation_commit: deployment.implementation_commit } };
  }
  if (dc === UNKNOWN || dc == null) return { state: 'not-assessed', basis: null, reason: 'deployed_commit_unknown' };
  if (same) {
    return { state: 'matches', basis: { ...basisCommon, implementation_commit: dc, ...(HEX64_RE.test(deployment.implementation_code_hash || '') ? { implementation_code_hash: deployment.implementation_code_hash } : {}) } };
  }
  return { state: 'changed-since', basis: { ...basisCommon, implementation_commit: dc } };
}

/**
 * Map an existing audit page's front matter (_audits/*.md) to an AuditRecord.
 * The pages carry no commit, hash, unresolved count or correspondence, so
 * those are the explicit unknown values and correspondence is not-assessed.
 * The page's `status` is kept as stated, not promoted to a remediation state.
 */
export function auditRecordFromPage(fm, { protocol_id }) {
  const has = (k) => fm && fm[k] !== undefined && fm[k] !== null && fm[k] !== '';
  const commit = has('audited_commit') ? String(fm.audited_commit) : UNKNOWN;
  const rec = {
    protocol_id,
    auditor: has('auditor') ? String(fm.auditor) : '',
    report_ref: has('report_url') ? String(fm.report_url) : '',
    report_sha256: has('report_sha256') ? String(fm.report_sha256) : UNKNOWN,
    report_date: has('date') ? String(fm.date) : '',
    scope_as_stated: has('scope') ? String(fm.scope) : UNKNOWN,
    not_reviewed_as_stated: has('not_reviewed') ? String(fm.not_reviewed) : UNKNOWN,
    audited_commit: commit,
    unresolved_findings: UNKNOWN,
    remediation_status: UNKNOWN,
    status_as_stated_by_page: has('status') ? String(fm.status) : UNKNOWN,
    correspondence: has('correspondence') ? String(fm.correspondence) : 'not-assessed',
    correspondence_basis: has('correspondence_basis') ? fm.correspondence_basis : null,
    verified_at: UNKNOWN,
    source_ref: has('report_url') ? String(fm.report_url) : '',
  };
  return rec;
}

// ── BugBounty ───────────────────────────────────────────────────────────────

export function validateBugBounty(b) {
  const p = [];
  commonProblems(b, p);
  if (!BOUNTY_STATES.includes(b?.state)) p.push('state_invalid');
  if (!isDate(b?.observed_at)) p.push('observed_at_missing');
  if (b?.state === 'value') {
    if (!nonEmpty(b.programme_ref)) p.push('programme_ref_missing');
    else if (!sourceAdmission(b.programme_ref).admitted) p.push('programme_ref_not_admitted_195');
    if (!nonEmpty(b.scope_as_stated)) p.push('scope_as_stated_missing');
    const m = b.max_award_as_stated;
    if (!(m === UNKNOWN || (m && /^\d+(\.\d+)?$/.test(String(m.amount)) && nonEmpty(m.currency)))) p.push('max_award_invalid');
  }
  return { ok: p.length === 0, problems: p };
}

// ── #508 control events → control facts ─────────────────────────────────────

const ZERO_ADDRESS = '0x' + '0'.repeat(40);
const wordAddress = (w) => (typeof w === 'string' && /^0x[0-9a-fA-F]{64}$/.test(w) ? '0x' + w.slice(26).toLowerCase() : null);
const dataWord = (data, i) => (typeof data === 'string' && /^0x[0-9a-fA-F]*$/.test(data) && data.length >= 2 + 64 * (i + 1) ? '0x' + data.slice(2 + 64 * i, 2 + 64 * (i + 1)) : null);

/**
 * What each #508 event family does to #506 facts. `facet` events close the
 * facet and reopen it from the event; `deployment` events close the
 * deployment record and reopen it; `none` events change no #506 fact.
 */
export const EVENT_FACT_MAP = Object.freeze({
  implementation_change: { effect: 'deployment', note: 'implementation address from the event; commit and code hash unknown until read' },
  admin_change:          { effect: 'facet', facet: 'upgrade_authority', note: 'proxy admin from the event (AdminChanged newAdmin)' },
  ownership_transfer:    { effect: 'facet', facet: 'admin_role', note: 'owner from the event; the zero address is a verified none (renounced)' },
  role_change:           { effect: 'facet', facet: 'admin_role', note: 'role membership changed; reopened as unknown until a reviewer maps the role' },
  pause:                 { effect: 'none', note: 'a pause is a state, not a change of who holds the pause power' },
  timelock_operation:    { effect: 'none', note: 'a scheduled or executed call is not a change of the timelock delay' },
  oracle_configuration:  { effect: 'none', note: 'oracle dependence is a #505 factor, not a #506 control facet' },
});

/**
 * Turn one stored #508 control event into #506 fact changes.
 *   event     a control-events store row: { key, family, state, envelope: { chain_id, observed_at, value: { class, event, address, topics, data } } }
 *   context   { protocol_id, recorded_at, deployment? } (deployment: the open ProtocolDeployment for the event's contract)
 * Returns { observations: [ControlObservation], deployment: { closes, opens } | null, reason }.
 * Superseded (reorged) events and events that are not observed_event change nothing.
 */
export function controlFactChangesFromEvent(event, { protocol_id, recorded_at, deployment = null } = {}) {
  const none = (reason) => ({ observations: [], deployment: null, reason });
  if (!event || event.state !== 'observed') return none('event_not_observed');
  const env = event.envelope || {};
  const v = env.value || {};
  if (v.class !== 'observed_event') return none('not_an_observed_event');
  const map = EVENT_FACT_MAP[event.family];
  if (!map) return none('family_unknown');
  if (map.effect === 'none') return none('no_506_fact');
  if (!isCanonicalId(protocol_id, 'protocol')) throw new TypeError('controlFactChangesFromEvent needs the protocol_id (prt_) of the event\'s protocol');
  if (!isDate(env.observed_at) || !isDate(recorded_at)) throw new TypeError('controlFactChangesFromEvent needs the event observed_at and a recorded_at');
  // The collector keys chains by EVM chain number; this contract uses CAIP-2.
  const chain_id = Number.isInteger(env.chain_id) || /^\d+$/.test(String(env.chain_id ?? '')) ? `eip155:${env.chain_id}` : env.chain_id;
  const address = typeof v.address === 'string' ? v.address.toLowerCase() : null;
  const source_ref = `control-event:${event.key}`;
  const base = { protocol_id, chain_id, address, observed_at: env.observed_at, recorded_at, source_class: 'chain_state', source_ref, closes_prior: true };
  const topics = Array.isArray(v.topics) ? v.topics : [];

  if (map.effect === 'deployment') {
    if (!deployment) return none('deployment_record_missing');
    if (deployment.chain_id !== chain_id || deployment.address !== address) return none('deployment_record_mismatch');
    // Upgraded(address indexed implementation) names the implementation; BeaconUpgraded names a beacon, so the implementation is unknown.
    const impl = v.event === 'Upgraded' ? wordAddress(topics[1]) : null;
    const opens = {
      ...deployment, implementation_address: impl ?? UNKNOWN, implementation_code_hash: UNKNOWN, implementation_commit: UNKNOWN,
      implementation_changed_at: env.observed_at, as_of: env.observed_at, source_ref,
      ...(v.event === 'BeaconUpgraded' ? { proxy_pattern: 'beacon' } : {}),
    };
    delete opens.state; delete opens.tombstoned_at;
    opens.state = deploymentState(opens);
    return { observations: [], deployment: { closes: { chain_id, address, valid_to: env.observed_at, closed_by: source_ref }, opens }, reason: impl ? 'implementation_changed' : 'implementation_unresolved' };
  }

  if (event.family === 'admin_change') {
    const admin = wordAddress(dataWord(v.data, 1)); // AdminChanged(address previousAdmin, address newAdmin): both in data
    if (!admin) return { observations: [{ ...base, facet: map.facet, value_state: 'unknown', value: null }], deployment: null, reason: 'event_unreadable' };
    return { observations: [{ ...base, facet: map.facet, value_state: 'value', value: admin, holder_type: 'unknown' }], deployment: null, reason: 'holder_changed' };
  }
  if (event.family === 'ownership_transfer') {
    const owner = wordAddress(topics[2]); // OwnershipTransferred(address indexed previousOwner, address indexed newOwner)
    if (!owner) return { observations: [{ ...base, facet: map.facet, value_state: 'unknown', value: null }], deployment: null, reason: 'event_unreadable' };
    if (owner === ZERO_ADDRESS) return { observations: [{ ...base, facet: map.facet, value_state: 'none', value: null }], deployment: null, reason: 'renounced' };
    return { observations: [{ ...base, facet: map.facet, value_state: 'value', value: owner, holder_type: 'unknown' }], deployment: null, reason: 'holder_changed' };
  }
  // role_change: which role is the admin role needs a reviewer, so the fact reopens as unknown.
  return { observations: [{ ...base, facet: map.facet, value_state: 'unknown', value: null }], deployment: null, reason: 'needs_review' };
}

// ── Serialization ───────────────────────────────────────────────────────────

/**
 * Serialize an audit, scanner-derived or control fact for display or an API.
 * Every output carries as_of, source_ref and the limitation statement; audit
 * items also carry scope, what was not reviewed and the verification date.
 * Throws when as_of or source is missing: an undated, unsourced fact is never
 * rendered.
 */
export function serializeFact(kind, fact, { as_of } = {}) {
  if (!isDate(as_of)) throw new TypeError('serializeFact needs as_of');
  const source_ref = fact?.source_ref ?? (Array.isArray(fact?.source_refs) ? fact.source_refs.join(' ') : null);
  if (!nonEmpty(source_ref) && kind !== 'control') throw new TypeError('serializeFact needs a source_ref');
  const out = { kind, as_of, source_ref: nonEmpty(source_ref) ? source_ref : UNKNOWN, limitation: LIMITATION_STATEMENT };
  if (kind === 'audit' || kind === 'scanner') {
    out.auditor = fact.auditor ?? UNKNOWN;
    out.report_ref = fact.report_ref ?? UNKNOWN;
    out.report_date = fact.report_date ?? UNKNOWN;
    out.scope_as_stated = fact.scope_as_stated ?? UNKNOWN;
    out.not_reviewed_as_stated = fact.not_reviewed_as_stated ?? UNKNOWN;
    out.verified_at = fact.verified_at ?? UNKNOWN;
    out.audited_commit = fact.audited_commit ?? UNKNOWN;
    out.correspondence = CORRESPONDENCE_STATES.includes(fact.correspondence) ? fact.correspondence : 'not-assessed';
    if (out.correspondence === 'matches' && !basisProblems(fact.correspondence_basis).ok) out.correspondence = 'not-assessed';
    out.correspondence_basis = out.correspondence === 'not-assessed' || out.correspondence === 'not-stated' ? null : fact.correspondence_basis;
    out.unresolved_findings = fact.unresolved_findings ?? UNKNOWN;
    out.remediation_status = fact.remediation_status ?? UNKNOWN;
  } else if (kind === 'control') {
    out.facet = fact.facet ?? UNKNOWN;
    out.state = FACT_STATES.includes(fact.state) ? fact.state : UNKNOWN;
    if (out.state === 'value') out.value = fact.value;
    out.freshness = fact.freshness ?? UNKNOWN;
  } else if (kind === 'bounty') {
    out.state = BOUNTY_STATES.includes(fact.state) ? fact.state : UNKNOWN;
    out.scope_as_stated = fact.scope_as_stated ?? UNKNOWN;
    out.observed_at = fact.observed_at ?? UNKNOWN;
  } else {
    throw new TypeError(`unknown fact kind ${kind}`);
  }
  return out;
}

/**
 * Evidence view of a protocol's audits against its deployments: one entry per
 * audit with its correspondence. Deliberately no count, total or score: the
 * number of audits is never evidence of safety (AUDIT_COUNT_RULE).
 */
export function auditEvidence(audits, deploymentsByAudit = () => null, { as_of } = {}) {
  return (audits || []).map((a) => {
    const c = correspondence(a, deploymentsByAudit(a));
    return serializeFact('audit', { ...a, correspondence: c.state, correspondence_basis: c.basis }, { as_of });
  });
}
