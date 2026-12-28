// worker/lib/crosswalk-apply.js — apply accepted crosswalk proposals with
// their provenance, and attribute provider observations through the
// crosswalk (#154, feeding #161).
// ----------------------------------------------------------------------------
// reconcile.js (#154) is a pure diff that proposes contract-exact mappings.
// This module is the write side: a proposal becomes a registry mapping only
// on steward acceptance. The mapping row carries the listing's own
// provenance:
//   source_ref       the provider's source-register id
//   observed_at      when the provider listed it (listing.observedAt)
//   recorded_by      the accepting steward
//   evidence_locator the listing run and provider id
//   evidence_hash    sha256 of the listing as received
// Replaying the same acceptance writes nothing (stable event key per listing).
//
// attributeObservation() is the read side for source selection (#161): an
// observation that a provider reports under its own id is attributed to a
// registry subject only through a non-disputed mapping valid when the
// provider observed it, as the registry knew it then. Anything else is
// unattributed, and an unattributed observation never feeds a cap.
// ----------------------------------------------------------------------------

import { addMapping, _internals as R } from './registry.js';
import { runStatus, RUN_STATUS } from './reconcile.js';

export const CROSSWALK_APPLY_VERSION = '1.0.0';
export const ATTRIBUTION = Object.freeze(['attributed', 'unmapped', 'disputed', 'mismatch', 'ambiguous']);

function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Evidence for one provider listing run: a locator and a content hash. */
export async function listingEvidence(listing) {
  if (!listing?.provider || !Number.isSafeInteger(listing.observedAt)) throw new TypeError('listing needs provider and observedAt');
  return {
    locator: `provider-listing:${listing.provider}@${new Date(listing.observedAt).toISOString()}`,
    hash: await sha256Hex(canonicalJson(listing)),
  };
}

export const proposalKey = (p) => `xw:${p.provider}|${p.provider_id_kind}|${p.provider_id}->${p.subject_id}`;

/**
 * Apply the accepted proposals of one reconcile() result.
 *   result:   reconcile() output (proposals, blocked_subjects)
 *   listings: the listings that result was computed from
 *   opts: { accepted: Set<proposalKey>, steward: 'steward:<id>', recordedAt,
 *           sourceRefFor?: (provider) => string }
 * Returns [{ key, status, ... }]: applied | no-op | awaiting-steward |
 * rejected-blocked | rejected-stale (a different current mapping exists now, or
 * the mapping was closed after this listing was taken: only a newer one reopens it) |
 * rejected-incomplete-run (the listing's run was partial, unavailable or
 * silent: such a run changes no mapping, even if a proposal names it).
 */
export async function applyAcceptedProposals(db, result, listings, opts = {}) {
  const { accepted = new Set(), steward, recordedAt } = opts;
  if (typeof steward !== 'string' || !/^steward:.+/.test(steward)) throw new TypeError("acceptance needs a 'steward:<id>' actor");
  if (!Number.isSafeInteger(recordedAt)) throw new TypeError('recordedAt (unix ms) is required');
  const sourceRefFor = opts.sourceRefFor || ((p) => `provider:${p}`);
  const byProvider = new Map(listings.map((l) => [l.provider, l]));
  const blocked = new Set(result.blocked_subjects || []);
  const out = [];
  for (const p of result.proposals || []) {
    const key = proposalKey(p);
    if (!accepted.has(key)) { out.push({ key, status: 'awaiting-steward' }); continue; }
    if (blocked.has(p.subject_id)) { out.push({ key, status: 'rejected-blocked' }); continue; }
    const listing = byProvider.get(p.provider);
    if (!listing) throw new TypeError(`no listing for provider ${p.provider}`);
    const run = runStatus({ ...listing.run, items: listing.items });
    if (run !== RUN_STATUS.complete) { out.push({ key, status: 'rejected-incomplete-run', run_status: run }); continue; }
    const cur = await db.prepare(
      `SELECT subject_id FROM registry_identifier_mappings
        WHERE provider = ? AND provider_id_kind = ? AND provider_id = ? AND valid_to IS NULL`,
    ).bind(p.provider, p.provider_id_kind, String(p.provider_id)).all();
    if (cur.results.some((r) => r.subject_id !== p.subject_id)) { out.push({ key, status: 'rejected-stale', current: cur.results.map((r) => r.subject_id) }); continue; }
    const ev = await listingEvidence(listing);
    const prov = {
      sourceRef: sourceRefFor(p.provider), observedAt: listing.observedAt, recordedAt, recordedBy: steward,
      evidenceLocator: `${ev.locator}#${p.provider_id}`, evidenceHash: ev.hash,
    };
    if (cur.results.length) { out.push({ key, status: 'no-op' }); continue; }
    // Closed since (delisted, or corrected): a listing the steward had already seen cannot bring it back.
    const eventKey = `${key}@${listing.observedAt}`;
    const { closed } = await db.prepare(
      `SELECT MAX(closed_at) AS closed FROM registry_identifier_mappings WHERE provider = ? AND provider_id_kind = ? AND provider_id = ? AND subject_id = ?`,
    ).bind(p.provider, p.provider_id_kind, String(p.provider_id), p.subject_id).first();
    if (closed != null && listing.observedAt <= closed && !(await R.eventExists(db, eventKey))) { out.push({ key, status: 'rejected-stale', closed_at: closed }); continue; }
    const r = await addMapping(db, {
      provider: p.provider, providerIdKind: p.provider_id_kind, providerId: p.provider_id, subjectId: p.subject_id,
      method: p.method, confidence: 'high', validFrom: listing.observedAt,
    }, prov, { reason: `accepted ${p.method} proposal (contracts ${(p.evidence || []).join(', ')})`, eventKey });
    out.push({ key, status: r.status, evidence: { locator: prov.evidenceLocator, hash: ev.hash } });
  }
  return out;
}

/**
 * The mapping of a provider id at `at`, as known at `knownAt` (default at).
 * Returns { status: mapped|unmapped|disputed|ambiguous, subject_id, provenance }.
 */
export async function mappingAt(db, { provider, kind = 'asset', providerId, at, knownAt = at }) {
  const { results } = await db.prepare(
    `SELECT * FROM registry_identifier_mappings
      WHERE provider = ? AND provider_id_kind = ? AND provider_id = ? AND ${R.AS_OF_SQL}
      ORDER BY recorded_at DESC, id DESC`,
  ).bind(provider, kind, String(providerId), ...R.asOfBinds(at, knownAt)).all();
  if (!results.length) return { status: 'unmapped', subject_id: null, provenance: null };
  const subjects = [...new Set(results.map((r) => r.subject_id))];
  if (results.some((r) => r.state === 'disputed')) return { status: 'disputed', subject_id: null, provenance: results.map(prov) };
  if (subjects.length > 1) return { status: 'ambiguous', subject_id: null, provenance: results.map(prov) };
  return { status: 'mapped', subject_id: subjects[0], provenance: prov(results[0]) };
  function prov(r) {
    return { mapping_id: r.id, method: r.method, source_ref: r.source_ref, observed_at: r.observed_at, recorded_at: r.recorded_at,
      recorded_by: r.recorded_by, evidence_locator: r.evidence_locator, evidence_hash: r.evidence_hash };
  }
}

/**
 * Attribute one provider observation to a registry subject.
 *   obs: { provider, provider_id, provider_id_kind?, subject_id, observed_at, ingested_at? }
 * The mapping must be valid at observed_at as known at ingested_at (when we
 * wrote the observation), so a later re-mapping never re-attributes history.
 */
export async function attributeObservation(db, obs) {
  const m = await mappingAt(db, {
    provider: obs.provider, kind: obs.provider_id_kind || 'asset', providerId: obs.provider_id,
    at: obs.observed_at, knownAt: obs.ingested_at ?? obs.observed_at,
  });
  if (m.status !== 'mapped') return { verdict: m.status, usable: false, mapping: m };
  if (m.subject_id !== obs.subject_id) return { verdict: 'mismatch', usable: false, mapping: m };
  return { verdict: 'attributed', usable: true, mapping: m };
}
