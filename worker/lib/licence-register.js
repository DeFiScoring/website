// Source licence register and publish-time check (#195).
//
// The register (docs/data-contracts/source-licences.json) says, per licence
// id, which publication channels a source's fields may reach. This module
// decides, for one field on one channel at one time:
//
//   permitted | permitted_with_attribution | withheld (reason)
//
// and applies that decision the same way to a public page record, an export
// row and an API item, so a field withheld on one channel is withheld with
// the same reason everywhere its licence says so.
//
// Fail-closed: an unknown licence id, a licence that is not active (proposed,
// under review, expired, terminated, rejected) or a channel its redistribution class
// does not cover is withheld. Nothing in this module grants a right; a row
// becomes `active` only when the register records an owner decision for it
// (`decision_ref`), which registerProblems() enforces.
//
// Wired into the evidence endpoint (worker/handlers/v1/evidence.js, owner
// decision 2026-12-16, #222/#195) through sourceRegisterFor() on the `api`
// channel; every value there is withheld until grants are recorded.
// Not yet wired into the other live handlers: every current upstream is `under_review`
// (no recorded grant), so enforcing it today would withhold all market data.
// Wiring is the owner decision in #195 (select sources, or "defer; publish
// only fields permitted today"). The v1 directory already accepts
// `withheldFields` (worker/handlers/v1/assets.js); withheldFieldsFor() returns
// that set.

import { CHANNELS, REDISTRIBUTION, licenceDate, fieldDecision } from '../../assets/js/pro/source-licence.js';
import { termsProblems } from './source-rights.js';
export { CHANNELS, REDISTRIBUTION, EXPIRING_WINDOW_MS, effectiveState, fieldDecision } from '../../assets/js/pro/source-licence.js';

export const LICENCE_STATES = Object.freeze(['proposed', 'under_review', 'active', 'expiring', 'expired', 'terminated', 'rejected']);

/** Problems with the register document itself (strings; [] when valid). */
export function registerProblems(reg) {
  const p = [];
  if (!reg || reg.schema !== 'source-licences/1') return ['register schema must be source-licences/1'];
  const ids = new Set();
  for (const l of reg.licences || []) {
    const w = `licence ${l.licence_id ?? '(no id)'}`;
    if (!l.licence_id || ids.has(l.licence_id)) p.push(`${w}: missing or duplicate licence_id`);
    ids.add(l.licence_id);
    if (!l.source) p.push(`${w}: no source`);
    if (!LICENCE_STATES.includes(l.state)) p.push(`${w}: state ${l.state}`);
    if (!Object.hasOwn(REDISTRIBUTION, l.redistribution)) p.push(`${w}: redistribution class ${l.redistribution}`);
    if (!Array.isArray(l.upstreams) || !l.upstreams.length) p.push(`${w}: no upstream lineage`);
    if ((l.state === 'active' || l.state === 'expiring') && !l.decision_ref) p.push(`${w}: ${l.state} without an owner decision_ref (no grant is assumed)`);
    if ((l.state === 'active' || l.state === 'expiring') && licenceDate(l.effective) === null) p.push(`${w}: ${l.state} without an effective date`);
    if (l.state === 'rejected' && !l.decision_ref) p.push(`${w}: rejected without an owner decision_ref (a rejection is a decision too)`);
    if (l.state === 'rejected' && l.redistribution !== 'none') p.push(`${w}: rejected with redistribution ${l.redistribution}`);
    if (l.expires != null && licenceDate(l.expires) === null) p.push(`${w}: expires is not YYYY-MM-DD`);
    for (const t of termsProblems(l)) p.push(`${w}: ${t}`);
    for (const k of ['contract', 'quote', 'account_id', 'api_key', 'price']) if (k in l) p.push(`${w}: private field ${k} must not be in the public register`);
  }
  return p;
}

/**
 * Decision for a field derived from several licensed inputs (e.g. a
 * capitalization from a price and a supply): withheld if any input is, and
 * carrying every input's attribution otherwise.
 */
export function derivedDecision(reg, licenceIds, channel, now) {
  const ids = Array.isArray(licenceIds) ? licenceIds : [licenceIds];
  if (!ids.length) return { decision: 'withheld', reason: 'licence_unknown' };
  const ds = ids.map((id) => fieldDecision(reg, id, channel, now));
  const w = ds.find((d) => d.decision === 'withheld');
  if (w) return w;
  const attrs = [...new Set(ds.map((d) => d.attribution).filter(Boolean))].sort();
  return attrs.length ? { decision: 'permitted_with_attribution', attribution: attrs.join(' · '), attributions: attrs, licence_ids: ids } : { decision: 'permitted', licence_ids: ids };
}

/**
 * Apply the check to one record. fieldLicences maps field name → licence id.
 * A field mapped to no licence id (empty list) is withheld (fail-closed); fields absent from the map are left to the caller. Returns a new record
 * with withheld fields set to null, plus `withheld` {field: reason} and the
 * de-duplicated `attributions` to show beside it.
 */
export function applyLicences(record, fieldLicences, reg, channel, now) {
  const out = { ...record };
  const withheld = {};
  const attributions = new Set();
  for (const field of Object.keys(record)) {
    if (!Object.hasOwn(fieldLicences, field)) continue;
    const d = derivedDecision(reg, fieldLicences[field], channel, now);
    if (d.decision === 'withheld') { out[field] = null; withheld[field] = d.reason; }
    else for (const a of d.attributions || []) attributions.add(a);
  }
  return { record: out, withheld, attributions: [...attributions].sort() };
}

/** Field paths to pass as `withheldFields` to the v1 directory. */
export function withheldFieldsFor(reg, fieldLicences, channel, now) {
  return new Set(Object.entries(fieldLicences)
    .filter(([, id]) => derivedDecision(reg, id, channel, now).decision === 'withheld').map(([f]) => f));
}

/** Two licences are independent only when their upstream lineages share nothing (#194). */
export function independence(reg, a, b) {
  const la = (reg?.licences || []).find((x) => x.licence_id === a);
  const lb = (reg?.licences || []).find((x) => x.licence_id === b);
  if (!la || !lb) return { independent: false, reason: 'licence_unknown', shared: [] };
  const ua = new Set([la.source, ...(la.upstreams || [])]);
  const shared = [...new Set([lb.source, ...(lb.upstreams || [])])].filter((u) => ua.has(u)).sort();
  return shared.length ? { independent: false, reason: 'shared_upstream', shared } : { independent: true, shared: [] };
}

/**
 * The register as a per-source map for one channel at `now`, in the shape the
 * browser export and the evidence endpoint read (#222):
 *   { register_version, sources: { <source>: { redistribution: 'allowed'|'forbidden', licence } } }
 * A source is `allowed` only when every licence row naming it is permitted on
 * the channel by fieldDecision(); anything else is `forbidden` with the
 * licence id and reason. An invalid register yields null, so the caller
 * clears nothing (fail closed). A source absent from the register is absent
 * from the map, which also clears nothing.
 */
export function sourceRegisterFor(reg, channel, now) {
  if (!CHANNELS.includes(channel) || registerProblems(reg).length) return null;
  const sources = {};
  for (const l of reg.licences) {
    const d = fieldDecision(reg, l.licence_id, channel, now);
    const ok = d.decision !== 'withheld';
    const licence = ok ? (d.attribution ? `${l.licence_id} (${d.attribution})` : l.licence_id) : `${l.licence_id} (${d.reason})`;
    const prev = sources[l.source];
    if (prev && prev.redistribution === 'forbidden') continue;
    sources[l.source] = ok && (!prev || prev.redistribution === 'allowed')
      ? { redistribution: 'allowed', licence: prev ? `${prev.licence}; ${licence}` : licence }
      : { redistribution: 'forbidden', licence };
  }
  return { register_version: `${reg.schema}@${reg.reviewed_at ?? 'undated'}:${channel}`, channel, sources };
}
