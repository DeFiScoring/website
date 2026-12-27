// Field permissions from report preview through distribution and source exit (#744).
//
// One evaluator decides, for one output field on one channel, for one
// audience, purpose and territory at one time:
//
//   allow | redact | withhold | deny
//
// Each decision carries a non-sensitive reason code, the policy version and a
// replay class. Preview, generation, download, regeneration and delivery all
// call evaluateField(); nothing else decides a data right.
//
// This is not a second licence registry. The source register stays
// docs/data-contracts/source-licences.json, read through
// worker/lib/licence-register.js (#195). A policy record here narrows one
// register licence, keyed by its licence_id, to a field or derived value, a
// source revision, audiences, purposes, territories and channels. It carries
// the attribution, transformations, onward distribution, processor, retention,
// expiry, termination treatment and reviewer role. The private decision
// behind it is referenced by an opaque id (decision_ref), never quoted.
//
// Three checks stay independent (#744 scope): plan entitlement, tenant
// authorization and data rights. distributionGate() needs all three. A paid
// plan never upgrades a data right, and a data right never authorizes a
// tenant.
//
// Fail-closed. An unknown licence, a licence that is not in force, a missing,
// pending, revoked, expired or not-yet-effective policy, a revision mismatch,
// or an audience, purpose, territory or channel outside the record each
// withhold that field. In production mode a synthetic policy is never in
// force, so a fixture pass cannot enable external use.
//
// Pure. No D1, KV, fetch or clock: callers pass `at` (epoch ms). The proposed
// persistence is test/fixtures/field-permissions/proposed-field-policies.sql
// (no migration slot taken).

import { effectiveState, REDISTRIBUTION } from './licence-register.js';

export const POLICY_SCHEMA = 'field-policy/1';
export const OUTPUT_CHANNELS = Object.freeze(['internal_display', 'pdf_private', 'pdf_shared', 'csv', 'json', 'api', 'embed', 'mcp']);
// Output channel → the register channel class whose redistribution covers it.
export const REGISTER_CHANNEL = Object.freeze({
  internal_display: 'page', pdf_private: 'page', pdf_shared: 'export', csv: 'export', json: 'export', api: 'api', embed: 'api', mcp: 'api',
});
// Channels that leave the subscriber's own session.
export const EXTERNAL_CHANNELS = Object.freeze(['pdf_shared', 'csv', 'json', 'api', 'embed', 'mcp']);
export const AUDIENCES = Object.freeze(['internal', 'subscriber', 'recipient', 'api_consumer', 'ai_host']);
export const DECISIONS = Object.freeze(['allow', 'redact', 'withhold', 'deny']);
export const USE_MODES = Object.freeze(['raw', 'derivative']);
export const POLICY_STATUSES = Object.freeze(['in_force', 'pending_owner_review', 'revoked']);
// Termination treatment → what can be replayed after the source exits.
export const TERMINATION = Object.freeze({
  retain_full: 'full_input', retain_derivative: 'derivative_only', retain_evidence: 'evidence_only', discard: 'unavailable',
});
export const REPLAY_ORDER = Object.freeze(['full_input', 'derivative_only', 'evidence_only', 'unavailable']);
export const DERIVATIVES = Object.freeze({
  // Round to the nearest 1,000 (for amounts).
  bucket_1k: (v) => Math.round(Number(v) / 1000) * 1000,
  // Five equal bands over a declared range; returns a label, never a number.
  band_5: (v, { min = 0, max = 1 } = {}) => `band ${Math.min(5, Math.max(1, Math.floor(((Number(v) - min) / (max - min)) * 5) + 1))} of 5`,
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = (d) => (typeof d === 'string' && DAY.test(d) ? Date.parse(d + 'T00:00:00Z') : null);
const OPAQUE_REF = /^dec_[a-z0-9]{6,32}$/;
const PRIVATE_KEYS = ['contract', 'quote', 'price', 'fee', 'account_id', 'api_key', 'email', 'counterparty', 'terms_text'];
// Register-owned facts that must not be restated here (single registry).
const REGISTER_KEYS = ['redistribution', 'licence_state', 'upstreams', 'endpoints', 'source'];

/** Problems with a policy document, given the register it narrows ([] when valid). */
export function policyProblems(doc, register) {
  const p = [];
  if (!doc || doc.schema !== POLICY_SCHEMA) return [`policy schema must be ${POLICY_SCHEMA}`];
  const licences = new Set((register?.licences || []).map((l) => l.licence_id));
  const seen = new Set();
  for (const r of doc.policies || []) {
    const w = `policy ${r.policy_id ?? '(no id)'}@${r.version ?? '?'}`;
    const key = `${r.policy_id}@${r.version}`;
    if (!r.policy_id || !Number.isInteger(r.version) || r.version < 1 || seen.has(key)) p.push(`${w}: missing, invalid or duplicate policy_id/version`);
    seen.add(key);
    const inputs = r.kind === 'derived' ? r.input_licence_ids : [r.licence_id];
    if (!['raw', 'derived'].includes(r.kind)) p.push(`${w}: kind must be raw or derived`);
    if (!Array.isArray(inputs) || !inputs.length) p.push(`${w}: no licence reference`);
    for (const id of inputs || []) if (!licences.has(id)) p.push(`${w}: licence ${id} is not in the source register`);
    if (typeof r.subject !== 'string' || !/^(field|derived):[a-z0-9_]+$/.test(r.subject)) p.push(`${w}: subject must be field:<name> or derived:<name>`);
    if (!r.source_revision) p.push(`${w}: no source_revision`);
    if (!POLICY_STATUSES.includes(r.status)) p.push(`${w}: status ${r.status}`);
    if (r.status === 'in_force' && !OPAQUE_REF.test(r.decision_ref || '')) p.push(`${w}: in_force without an opaque decision_ref (dec_…)`);
    if (r.decision_ref != null && !OPAQUE_REF.test(r.decision_ref)) p.push(`${w}: decision_ref must be opaque (dec_…), never text or a link`);
    if (dayMs(r.effective) === null) p.push(`${w}: effective is not YYYY-MM-DD`);
    if (r.expires != null && dayMs(r.expires) === null) p.push(`${w}: expires is not YYYY-MM-DD`);
    if (!Object.hasOwn(TERMINATION, r.termination)) p.push(`${w}: termination ${r.termination}`);
    if (!Number.isInteger(r.retention_days) || r.retention_days < 0) p.push(`${w}: retention_days must be a non-negative integer`);
    if (typeof r.onward_distribution !== 'boolean') p.push(`${w}: onward_distribution must be boolean`);
    if (!r.processor) p.push(`${w}: no processor`);
    if (!/^role:[a-z_]+$/.test(r.reviewer || '')) p.push(`${w}: reviewer must be a role (role:…), never a person`);
    if (typeof r.synthetic !== 'boolean') p.push(`${w}: synthetic must be boolean`);
    if (r.attribution != null && (typeof r.attribution.text !== 'string' || !r.attribution.text || typeof r.attribution.mandatory !== 'boolean')) p.push(`${w}: attribution needs text and mandatory`);
    for (const k of PRIVATE_KEYS) if (k in r) p.push(`${w}: private field ${k} must not be in a public policy record`);
    for (const k of REGISTER_KEYS) if (k in r) p.push(`${w}: ${k} belongs to the source register, not the policy record`);
    for (const [i, u] of (r.uses || []).entries()) {
      const uw = `${w} use ${i}`;
      if (!OUTPUT_CHANNELS.includes(u.channel)) p.push(`${uw}: channel ${u.channel}`);
      if (!USE_MODES.includes(u.mode)) p.push(`${uw}: mode ${u.mode}`);
      for (const a of u.audiences || []) if (!AUDIENCES.includes(a)) p.push(`${uw}: audience ${a}`);
      if (!(u.audiences || []).length || !(u.purposes || []).length || !(u.territories || []).length) p.push(`${uw}: audiences, purposes and territories must each be listed (no wildcard)`);
      if ([...(u.purposes || []), ...(u.territories || []), ...(u.audiences || [])].includes('*')) p.push(`${uw}: wildcards are not allowed`);
      if (u.mode === 'derivative' && !Object.hasOwn(r.derivatives || {}, u.derivative)) p.push(`${uw}: derivative ${u.derivative} is not declared`);
      if (u.mode === 'derivative' && !Object.hasOwn(DERIVATIVES, u.derivative)) p.push(`${uw}: derivative ${u.derivative} has no implementation`);
      if (EXTERNAL_CHANNELS.includes(u.channel) && u.audiences?.some((a) => a !== 'internal') && !r.onward_distribution) p.push(`${uw}: external use without onward_distribution`);
    }
  }
  return p;
}

const replayOf = (policy) => (policy ? TERMINATION[policy.termination] : 'unavailable');
const out = (decision, reason, policy, extra = {}) => ({
  decision, reason,
  policy_id: policy ? policy.policy_id : null,
  policy_version: policy ? policy.version : null,
  replay_class: replayOf(policy),
  ...extra,
});

/** The policy records for one subject, newest version first. */
function recordsFor(policies, subject) {
  return (policies?.policies || []).filter((r) => r.subject === subject).sort((a, b) => b.version - a.version);
}

/**
 * Decide one field. `field` = { subject, source_revision }. `request` =
 * { channel, audience, purpose, territory, at, mode } where mode is
 * 'fixture' (synthetic policies count) or 'production' (they never do).
 */
export function evaluateField({ register, policies }, field, request) {
  const { channel, audience, purpose, territory, at, mode = 'production' } = request || {};
  if (!OUTPUT_CHANNELS.includes(channel)) return out('deny', 'unknown_channel', null);
  if (!AUDIENCES.includes(audience)) return out('deny', 'unknown_audience', null);
  if (!Number.isFinite(at)) return out('deny', 'no_decision_time', null);
  const all = recordsFor(policies, field?.subject);
  if (!all.length) return out('withhold', 'no_policy_record', null);
  const sameRev = all.filter((r) => r.source_revision === field.source_revision);
  if (!sameRev.length) return out('withhold', 'policy_revision_mismatch', null);
  // The newest version for this revision decides; an older version never revives a right.
  const pol = sameRev[0];
  if (pol.status === 'pending_owner_review') return out('withhold', 'policy_pending_owner_review', pol);
  if (pol.status !== 'in_force') return out('withhold', `policy_${pol.status}`, pol);
  if (mode !== 'fixture' && pol.synthetic) return out('withhold', 'synthetic_policy_not_in_force', pol);
  const eff = dayMs(pol.effective), exp = dayMs(pol.expires);
  if (eff === null || at < eff) return out('withhold', 'policy_not_yet_effective', pol);
  if (exp !== null && at >= exp) return out('withhold', 'policy_expired', pol);
  // The register licence(s) must be in force; the register is the only source of that fact.
  const inputs = pol.kind === 'derived' ? pol.input_licence_ids : [pol.licence_id];
  const lics = inputs.map((id) => (register?.licences || []).find((l) => l.licence_id === id));
  for (const [i, l] of lics.entries()) {
    if (!l) return out('withhold', 'licence_unknown', pol, { licence_id: inputs[i] });
    const st = effectiveState(l, at);
    if (st !== 'active' && st !== 'expiring') return out('withhold', `licence_${st}`, pol, { licence_id: inputs[i] });
  }
  // Find a use that covers channel, audience, purpose and territory; say which part failed.
  const uses = (pol.uses || []).filter((u) => u.channel === channel);
  if (!uses.length) return out('withhold', 'channel_not_permitted', pol);
  const byAud = uses.filter((u) => u.audiences.includes(audience));
  if (!byAud.length) return out('withhold', 'audience_not_permitted', pol);
  const byPurpose = byAud.filter((u) => u.purposes.includes(purpose));
  if (!byPurpose.length) return out('withhold', 'purpose_not_permitted', pol);
  const byTerr = byPurpose.filter((u) => u.territories.includes(territory));
  if (!byTerr.length) return out('withhold', 'territory_not_permitted', pol);
  const attribution = pol.attribution && pol.attribution.mandatory ? pol.attribution.text : (pol.attribution ? pol.attribution.text : null);
  const mandatory = !!(pol.attribution && pol.attribution.mandatory);
  // Raw first: it needs the register's redistribution class to cover the channel too.
  const raw = byTerr.find((u) => u.mode === 'raw');
  const regCh = REGISTER_CHANNEL[channel];
  // A raw field needs its register class to cover the channel. A derived
  // value (kind "derived") is a new value whose use the private decision
  // covers expressly; its inputs must still be in force (checked above).
  const rawCovered = pol.kind === 'derived' || lics.every((l) => (REDISTRIBUTION[l.redistribution] || []).includes(regCh));
  if (raw && rawCovered) return out('allow', 'in_force', pol, { attribution, attribution_mandatory: mandatory });
  const der = byTerr.find((u) => u.mode === 'derivative');
  if (der) {
    const d = (pol.derivatives || {})[der.derivative];
    if (!d || d.supported !== true) return out('withhold', 'derivative_unsupported', pol);
    if (d.supported_until && at >= dayMs(d.supported_until)) return out('withhold', 'derivative_unsupported', pol);
    return out('redact', raw ? 'raw_not_covered_by_register_derivative_permitted' : 'derivative_only', pol, { derivative: der.derivative, attribution, attribution_mandatory: mandatory });
  }
  return out('withhold', raw ? `licence_redistribution_excludes_${regCh}` : 'raw_not_permitted', pol);
}

/**
 * The three independent checks. `entitlement` = { allowed, reason },
 * `tenant` = { authorized, reason }, `rights` = the field decisions. A denial
 * of either of the first two carries no field detail.
 *
 * Rights fail closed. They must be a plain object with at least one field,
 * and every field must carry one of DECISIONS exactly: absent rights mean the
 * check was not made, and an unknown decision is not permission.
 */
export function distributionGate({ entitlement, tenant, rights } = {}) {
  if (!tenant || tenant.authorized !== true) return { ok: false, decision: 'deny', reason: 'tenant_not_authorized' };
  if (!entitlement || entitlement.allowed !== true) return { ok: false, decision: 'deny', reason: 'plan_not_entitled' };
  const fields = rights && typeof rights === 'object' && !Array.isArray(rights) ? Object.entries(rights) : [];
  if (!fields.length) return { ok: false, decision: 'deny', reason: 'rights_missing' };
  const where = (test) => fields.filter(([, d]) => test(d?.decision)).map(([k]) => k).sort();
  const unknown = where((x) => !DECISIONS.includes(x));
  if (unknown.length) return { ok: false, decision: 'deny', reason: 'field_decision_unknown', fields: unknown };
  const blocked = where((x) => x === 'deny');
  if (blocked.length) return { ok: false, decision: 'deny', reason: 'field_denied', fields: blocked };
  return { ok: true, decision: 'proceed', withheld: where((x) => x === 'withhold') };
}

// ── Rendering one artifact on one channel ───────────────────────────────────

const fmt2 = (v) => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const REASON_TEXT = Object.freeze({
  no_policy_record: 'no authorization on record',
  policy_revision_mismatch: 'terms do not cover this source revision',
  policy_pending_owner_review: 'terms pending owner review',
  policy_revoked: 'permission revoked',
  policy_expired: 'terms expired',
  policy_not_yet_effective: 'terms not yet in force',
  synthetic_policy_not_in_force: 'fixture terms only',
  channel_not_permitted: 'not permitted in this format',
  audience_not_permitted: 'not permitted for this audience',
  purpose_not_permitted: 'not permitted for this purpose',
  territory_not_permitted: 'not permitted in this territory',
  derivative_unsupported: 'derived form no longer supported',
  raw_not_permitted: 'display only',
});
export const reasonText = (code) => REASON_TEXT[code] || (code.startsWith('licence_') ? 'source terms not in force for this use' : 'withheld');

/**
 * Render one artifact for one request. `spec` = { artifact_id, as_of,
 * fields: [{ key, label, subject, source_revision, value, derivative_args }],
 * subtotals: [{ key, label, subject, source_revision, components: [keys] }],
 * notes: [{ text, refs: [keys] }], chart: { series: [keys] } }.
 * Returns { decisions, surfaces, coverage, attributions, forbidden }.
 * `forbidden` lists values that must not appear anywhere in this output
 * (for the leak check); it never leaves the server.
 */
export function renderArtifact(spec, ctx, request) {
  const decisions = {}, shown = {}, forbidden = [], attributions = new Set();
  for (const f of spec.fields) {
    const d = evaluateField(ctx, f, request);
    decisions[f.key] = d;
    if (d.decision === 'allow') { shown[f.key] = { text: fmt2(f.value), value: f.value, form: 'raw' }; }
    else if (d.decision === 'redact') {
      const v = DERIVATIVES[d.derivative](f.value, f.derivative_args || {});
      shown[f.key] = { text: typeof v === 'number' ? '≈ ' + fmt2(v) : v, value: v, form: d.derivative };
      forbidden.push(f.value);
    } else forbidden.push(f.value);
    if ((d.decision === 'allow' || d.decision === 'redact') && d.attribution) attributions.add(d.attribution);
  }
  // Subtotals: full only when every component is shown raw and the subtotal's
  // own policy allows it. Otherwise a revised subtotal over the visible raw
  // components, labelled with its coverage, so the hidden value cannot be
  // recovered by difference. No visible component: withheld.
  const subtotals = {};
  for (const s of spec.subtotals || []) {
    const own = evaluateField(ctx, s, request);
    decisions[s.key] = own;
    const comps = s.components.map((k) => spec.fields.find((f) => f.key === k));
    const visible = comps.filter((c) => decisions[c.key].decision === 'allow');
    const hidden = comps.filter((c) => decisions[c.key].decision !== 'allow').map((c) => c.key);
    const fullValue = comps.reduce((a, c) => a + Number(c.value), 0);
    if (own.decision !== 'allow') { subtotals[s.key] = { state: 'withheld', reason: own.reason, coverage: `0 of ${comps.length}` }; forbidden.push(fullValue); continue; }
    if (own.attribution) attributions.add(own.attribution);
    if (!hidden.length) { subtotals[s.key] = { state: 'full', value: fullValue, text: fmt2(fullValue), coverage: `${comps.length} of ${comps.length}` }; continue; }
    forbidden.push(fullValue);
    if (!visible.length) { subtotals[s.key] = { state: 'withheld', reason: 'no_component_permitted', coverage: `0 of ${comps.length}` }; continue; }
    const part = visible.reduce((a, c) => a + Number(c.value), 0);
    subtotals[s.key] = { state: 'revised', value: part, text: fmt2(part), coverage: `${visible.length} of ${comps.length}`, excludes: hidden };
  }
  // Labels and notes are free text. A withheld amount typed there as digits is taken out too.
  const digits = [...new Set(forbidden.flatMap((v) => representations(v, 2)))].sort((a, b) => b.length - a.length)
    .map((r) => new RegExp(`(?<![\\d.,])${r.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}(?!\\d|[.,]\\d)`, 'g'));
  const scrub = (text) => digits.reduce((t, re) => t.replace(re, '[withheld]'), String(text));
  spec = { ...spec, fields: spec.fields.map((f) => ({ ...f, label: scrub(f.label) })),
    subtotals: (spec.subtotals || []).map((s) => ({ ...s, label: scrub(s.label) })),
    notes: (spec.notes || []).map((n) => ({ ...n, text: scrub(n.text) })) };
  const line = (f) => {
    const d = decisions[f.key];
    if (shown[f.key]) return `${f.label}: ${shown[f.key].text}${d.attribution ? ` (${d.attribution})` : ''}`;
    return `${f.label}: withheld — ${reasonText(d.reason)}`;
  };
  const surfaces = {
    body: spec.fields.map(line),
    captions: spec.fields.map((f) => (shown[f.key] && decisions[f.key].attribution ? `${f.label}. ${decisions[f.key].attribution}` : `${f.label}`)),
    chart_data: (spec.chart?.series || []).map((k) => ({ key: k, value: shown[k] && typeof shown[k].value === 'number' ? shown[k].value : null, form: shown[k]?.form || 'withheld' })),
    notes: (spec.notes || []).map((n) => n.text.replace(/\{(\w+)\}/g, (_, k) => (shown[k] ? shown[k].text : '[withheld]'))),
    subtotals: Object.fromEntries(Object.entries(subtotals).map(([k, v]) => [k, v.state === 'withheld'
      ? `${(spec.subtotals.find((s) => s.key === k) || {}).label}: withheld (coverage ${v.coverage})`
      : `${(spec.subtotals.find((s) => s.key === k) || {}).label}: ${v.text}${v.state === 'revised' ? ` — revised coverage ${v.coverage}, excludes ${v.excludes.join(', ')}` : ''}`])),
    metadata: {
      artifact_id: spec.artifact_id, as_of: spec.as_of, channel: request.channel, audience: request.audience,
      policies: Object.fromEntries(Object.entries(decisions).map(([k, d]) => [k, { decision: d.decision, reason: d.reason, policy_version: d.policy_version, replay_class: d.replay_class }])),
    },
    ai_context: Object.fromEntries(spec.fields.filter((f) => shown[f.key]).map((f) => [f.key, { value: shown[f.key].value, form: shown[f.key].form, attribution: decisions[f.key].attribution || null }])),
    accessible_labels: spec.fields.map((f) => (shown[f.key] ? `${f.label}, ${shown[f.key].text}` : `${f.label}, withheld, ${reasonText(decisions[f.key].reason)}`)),
  };
  return { decisions, surfaces, subtotals, attributions: [...attributions].sort(), forbidden };
}

/** One rendered artifact as the bytes of one format (text). */
export function serialize(rendered, format) {
  const s = rendered.surfaces;
  const attr = rendered.attributions;
  if (format === 'csv') {
    const rows = [['field', 'value'], ...s.body.map((l) => { const i = l.indexOf(': '); return [l.slice(0, i), l.slice(i + 2)]; }),
      ...Object.values(s.subtotals).map((l) => { const i = l.indexOf(': '); return [l.slice(0, i), l.slice(i + 2)]; })];
    return rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n') + (attr.length ? `\n"attribution","${attr.join(' · ')}"` : '');
  }
  if (format === 'pdf' || format === 'print') {
    return [...s.body, ...Object.values(s.subtotals), '', ...s.captions, ...s.notes, attr.length ? 'Sources: ' + attr.join(' · ') : 'Sources: none shown', `As of ${s.metadata.as_of}`].join('\n');
  }
  if (format === 'embed') {
    return `<section aria-label="report">${s.accessible_labels.map((l) => `<p>${l.replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'))}</p>`).join('')}${attr.length ? `<footer>${attr.join(' · ')}</footer>` : ''}</section>`;
  }
  if (format === 'mcp') return JSON.stringify({ context: s.ai_context, attributions: attr, as_of: s.metadata.as_of });
  // json and api
  return JSON.stringify({ fields: s.body, subtotals: s.subtotals, chart: s.chart_data, notes: s.notes, metadata: s.metadata, attributions: attr });
}

/** Every textual representation of a number that a leak check looks for, with at least `min` digits. */
export function representations(v, min = 4) {
  const n = Number(v);
  const set = new Set([String(v), String(n), n.toFixed(2), fmt2(n), fmt2(n).replace(/,/g, ''), Math.round(n).toLocaleString('en-US')]);
  return [...set].filter((x) => x.replace(/[^0-9]/g, '').length >= min);
}

/** Forbidden values found in a serialized output ([] when clean). */
export function findForbidden(text, forbidden) {
  const hits = [];
  for (const v of forbidden) for (const r of representations(v)) if (text.includes(r)) hits.push(r);
  return [...new Set(hits)];
}

// ── Distribution: enqueue, then re-check at render ──────────────────────────

const enc = (s) => new TextEncoder().encode(s);
const hexOf = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (s) => hexOf(await crypto.subtle.digest('SHA-256', enc(s)));
async function hmacHex(key, s) {
  const k = await crypto.subtle.importKey('raw', enc(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hexOf(await crypto.subtle.sign('HMAC', k, enc(s)));
}
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object'
  ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',')}}` : JSON.stringify(v ?? null));

/**
 * Record a distribution request with the decisions it was made under.
 * Nothing is rendered or stored as a download here.
 */
export async function enqueueDistribution(spec, ctx, request) {
  const r = renderArtifact(spec, ctx, request);
  const snapshot = Object.fromEntries(Object.entries(r.decisions).map(([k, d]) => [k, `${d.decision}|${d.policy_id}@${d.policy_version}`]));
  const job_id = 'dist_' + (await sha256Hex(canon({ a: spec.artifact_id, ch: request.channel, aud: request.audience, rcpt: request.recipient_id, at: request.at }))).slice(0, 20);
  return { job_id, artifact_id: spec.artifact_id, request: { ...request }, snapshot };
}

/**
 * Render a queued job at `at` against the current policies. A recipient
 * mismatch, or any field whose decision changed since enqueue, refuses the
 * job: no artifact, no download token. `store` (a Map) receives a download
 * only on success, so a failed check leaves nothing reusable.
 */
export async function renderDistribution(job, spec, ctx, { recipient_id, at, store }) {
  if (recipient_id !== job.request.recipient_id) return { disposition: 'refused', reason: 'recipient_mismatch', download: null };
  const req = { ...job.request, at };
  const r = renderArtifact(spec, ctx, req);
  const now = Object.fromEntries(Object.entries(r.decisions).map(([k, d]) => [k, `${d.decision}|${d.policy_id}@${d.policy_version}`]));
  const changed = Object.keys({ ...job.snapshot, ...now }).filter((k) => job.snapshot[k] !== now[k]).sort();
  if (changed.length) return { disposition: 'refused', reason: 'permission_changed_since_enqueue', fields: changed, download: null };
  const bytes = serialize(r, req.channel === 'csv' ? 'csv' : req.channel === 'embed' ? 'embed' : req.channel === 'mcp' ? 'mcp' : req.channel.startsWith('pdf') ? 'pdf' : 'json');
  const digest = await sha256Hex(bytes);
  const download = { token: 'dl_' + digest.slice(0, 24), artifact_digest: digest, job_id: job.job_id };
  if (store) store.set(download.token, { bytes, job_id: job.job_id });
  return { disposition: 'rendered', download, rendered: r };
}

// ── Source exit ─────────────────────────────────────────────────────────────

const weakest = (classes) => classes.reduce((w, c) => (REPLAY_ORDER.indexOf(c) > REPLAY_ORDER.indexOf(w) ? c : w), 'full_input');

/**
 * Reconcile stored artifacts when a register licence exits at `exit_at`.
 * `artifacts` = [{ artifact_id, fields: [{ key, subject, licence_id, source_revision, value, observed_at, derivative }] }].
 * Per field, the termination treatment of its policy decides what is kept:
 *   full_input — value kept (until retention ends); derivative_only — only
 *   the derived form; evidence_only — a digest and the policy reference;
 *   unavailable — nothing. Fields of other licences are untouched.
 * The digest is keyed: a price or an amount has few possible values, so a plain
 * hash of it would give it away. `evidence_key` (random unless given) proves a
 * value later. Keep it apart from `retained`, or drop it.
 * Returns { reconciliation, retained, evidence_key } where `retained` holds only what may stay.
 */
export async function reconcileSourceExit(artifacts, { policies, licence_id, exit_at, evidence_key = hexOf(crypto.getRandomValues(new Uint8Array(32))) }) {
  const reconciliation = [], retained = [];
  for (const a of artifacts) {
    const perField = [], keep = { artifact_id: a.artifact_id, fields: [] };
    for (const f of a.fields) {
      if (f.licence_id !== licence_id) { keep.fields.push({ ...f, retained: 'full_input' }); perField.push({ key: f.key, replay_class: 'full_input', affected: false }); continue; }
      const pol = recordsFor(policies, f.subject).find((r) => r.source_revision === f.source_revision) || null;
      let cls = replayOf(pol);
      if (cls === 'full_input' && pol && f.observed_at + pol.retention_days * 86_400_000 <= exit_at) cls = 'evidence_only';
      const evidence = { key: f.key, input_digest: await hmacHex(evidence_key, canon({ v: f.value, at: f.observed_at, rev: f.source_revision })), policy: pol ? `${pol.policy_id}@${pol.version}` : null };
      if (cls === 'full_input') keep.fields.push({ ...f, retained: cls });
      else if (cls === 'derivative_only') keep.fields.push({ key: f.key, subject: f.subject, licence_id, derivative: f.derivative ?? null, retained: cls, ...evidence });
      else if (cls === 'evidence_only') keep.fields.push({ key: f.key, subject: f.subject, licence_id, retained: cls, ...evidence });
      perField.push({ key: f.key, replay_class: cls, affected: true, discarded: cls !== 'full_input' });
    }
    reconciliation.push({ artifact_id: a.artifact_id, replay_class: weakest(perField.map((x) => x.replay_class)), fields: perField });
    retained.push(keep);
  }
  return { reconciliation, retained, evidence_key };
}

/**
 * Regenerate an artifact after an exit. A value from the exited licence
 * observed after `exit_at` is refused outright (no regeneration from newer
 * values); otherwise only what `retained` kept can be used.
 */
export function regenerateAfterExit(retainedArtifact, newValues, { licence_id, exit_at }) {
  const newer = (newValues || []).filter((v) => v.licence_id === licence_id && v.observed_at > exit_at).map((v) => v.key);
  if (newer.length) return { ok: false, reason: 'source_exited_no_newer_values', fields: newer.sort() };
  const fields = retainedArtifact.fields.map((f) => (f.retained === 'full_input' ? { key: f.key, value: f.value }
    : f.retained === 'derivative_only' ? { key: f.key, value: f.derivative, form: 'derivative' }
      : { key: f.key, value: null, withheld: 'source_exited', evidence: f.input_digest }));
  return { ok: true, fields };
}

// ── Redacted matrix ─────────────────────────────────────────────────────────

/**
 * Decision matrix without values: subject × channel × audience → decision
 * and reason, for one purpose and territory. Register licences with no
 * in-force decision appear as pending owner review.
 */
export function policyMatrix({ register, policies }, subjects, { purpose, territory, at, mode }) {
  const rows = [];
  for (const s of subjects) for (const channel of OUTPUT_CHANNELS) for (const audience of AUDIENCES) {
    const d = evaluateField({ register, policies }, s, { channel, audience, purpose, territory, at, mode });
    rows.push({ subject: s.subject, source_revision: s.source_revision, channel, audience, decision: d.decision, reason: d.reason, policy_version: d.policy_version, replay_class: d.replay_class });
  }
  const pending = (register?.licences || []).filter((l) => !['active', 'expiring'].includes(effectiveState(l, at)))
    .map((l) => ({ licence_id: l.licence_id, state: effectiveState(l, at), status: 'pending_owner_review' }));
  return { purpose, territory, mode, rows, pending_owner_review: pending };
}
