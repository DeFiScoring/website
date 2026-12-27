// worker/lib/source-eligibility.js — may this provider's data be published? (#195, #114, #161)
// ----------------------------------------------------------------------------
// One answer per source, for the channels a published rank is served on:
//
//   licensed      every register row of the source is in force and covers
//                 every channel and every right asked for (a rank needs `derive`)
//   restricted    a decision exists, but does not cover this use now: a
//                 narrower redistribution class, a right the terms refuse, or
//                 the grant has expired
//   under_review  nobody has decided: proposed, under review, not yet in
//                 force, a right whose terms are unread or unclear, not in the
//                 register, or the register is invalid
//   rejected      the owner said no, or ended the licence
//
// A source with several register rows gets its worst one, because the
// publication gate needs every row to permit.
//
// This reads the owner's register (docs/data-contracts/source-licences.json)
// and grants nothing. `licensed` here means exactly what the publication gate
// accepts: both ask fieldDecision(). Freshness is a separate boundary and is
// reported beside the status, never folded into it.
// Contract: docs/data-contracts/source-eligibility.md.
// ----------------------------------------------------------------------------

import { CHANNELS, fieldDecision, effectiveState, registerProblems, independence } from './licence-register.js';
import { PUBLICATION_CHANNELS, PUBLICATION_RIGHTS } from './publication-gate.js';
import { RIGHTS, rightDecision } from './source-rights.js';
import { DATASETS } from './freshness.js';

export const SOURCE_ELIGIBILITY_VERSION = '1.1.0';
export const ELIGIBILITY = Object.freeze(['licensed', 'restricted', 'under_review', 'rejected']); // best to worst
/** What a source can attest (source-policy.js) → the dataset whose freshness budget bounds it. */
export const DATASET_FOR = Object.freeze({ price: 'price_observation', 'supply:circulating': 'supply_observation' });

const worst = (list) => list.reduce((a, b) => (ELIGIBILITY.indexOf(b) > ELIGIBILITY.indexOf(a) ? b : a), 'licensed');

function rowStatus(register, row, channels, rights, now) {
  const state = effectiveState(row, now);
  if (state === 'rejected' || state === 'terminated') return { status: 'rejected', reason: `licence_${state}` };
  if (state === 'expired') return { status: 'restricted', reason: 'licence_expired' };
  if (state !== 'active' && state !== 'expiring') return { status: 'under_review', reason: `licence_${state}` };
  for (const c of channels) {
    const d = fieldDecision(register, row.licence_id, c, now);
    if (d.decision === 'withheld') return { status: 'restricted', reason: d.reason };
  }
  const no = rights.map((r) => rightDecision(register, row.licence_id, r, now)).filter((d) => !d.permitted);
  if (no.length) {
    const refused = no.find((d) => d.reason.endsWith('_refused'));
    return refused ? { status: 'restricted', reason: refused.reason } : { status: 'under_review', reason: no[0].reason };
  }
  return { status: 'licensed', reason: state === 'expiring' ? 'licence_expiring' : null };
}

/** How old a value from this source may be. `approved: false` is a working value nobody has signed off. */
export function freshnessBoundary(attests = []) {
  const out = {};
  for (const a of attests) {
    const d = Object.hasOwn(DATASET_FOR, a) ? DATASETS[DATASET_FOR[a]] : null;
    out[a] = d ? { ...d, dataset: DATASET_FOR[a], approved: d.approved === true } : null;
  }
  return out;
}

/**
 * sourceEligibility(register, source, { now, channels, rights, attests })
 *   rights — uses the caller needs besides showing the value (source-rights.js)
 *   now — unix ms, required: a licence is judged at a time
 * Returns { source, status, reason, channels: { page|export|api: { permitted, reason } },
 *           rights: { derive|store_raw|keep_after_end|model_training: { permitted, reason } },
 *           attributions, expires, licences: [{ licence_id, status, reason }], freshness }.
 * `channels` and `rights` cover all of them, whatever was asked, so a page can show the
 * whole boundary.
 */
export function sourceEligibility(register, source, { now, channels = PUBLICATION_CHANNELS, rights = PUBLICATION_RIGHTS, attests = [] } = {}) {
  if (!Number.isSafeInteger(now)) throw new TypeError('now (unix ms) is required');
  if (!Array.isArray(channels) || !channels.length || channels.some((c) => !CHANNELS.includes(c))) throw new TypeError(`channels must name at least one of ${CHANNELS.join(', ')}`);
  if (!Array.isArray(rights) || rights.some((r) => !RIGHTS.includes(r))) throw new TypeError(`rights must be among ${RIGHTS.join(', ')}`);
  const valid = registerProblems(register).length === 0;
  const rows = valid ? register.licences.filter((l) => l.source === source) : [];
  const licences = rows.map((l) => ({ licence_id: l.licence_id, ...rowStatus(register, l, channels, rights, now) }));
  const status = licences.length ? worst(licences.map((l) => l.status)) : 'under_review';
  const reason = !valid ? 'register_invalid' : !licences.length ? 'not_in_register' : licences.find((l) => l.status === status && l.reason)?.reason ?? null;

  const attributions = new Set(), per = {};
  for (const c of CHANNELS) {
    const ds = rows.map((l) => fieldDecision(register, l.licence_id, c, now));
    const no = ds.find((d) => d.decision === 'withheld');
    per[c] = !ds.length ? { permitted: false, reason } : no ? { permitted: false, reason: no.reason } : { permitted: true, reason: null };
    if (per[c].permitted) for (const d of ds) if (d.attribution) attributions.add(d.attribution);
  }
  const uses = Object.fromEntries(RIGHTS.map((r) => {
    const no = rows.map((l) => rightDecision(register, l.licence_id, r, now)).find((d) => !d.permitted);
    return [r, !rows.length ? { permitted: false, reason } : no ?? { permitted: true, reason: null }];
  }));
  return {
    source, status, reason, channels: per, rights: uses, attributions: [...attributions].sort(),
    expires: rows.map((l) => l.expires).filter(Boolean).sort()[0] ?? null,
    licences, freshness: freshnessBoundary(attests),
  };
}

/** Every source the register names, plus `extra` ones, sorted by name. */
export function allSourceEligibility(register, opts, extra = []) {
  const named = registerProblems(register).length ? [] : register.licences.map((l) => l.source);
  return [...new Set([...named, ...extra])].sort().map((s) => sourceEligibility(register, s, opts));
}

/** The most sources, none sharing an upstream with another, that can be picked from `sources`. */
export function independentCount(register, sources) {
  const ids = (s) => (register?.licences || []).filter((l) => l.source === s).map((l) => l.licence_id);
  const apart = (a, b) => ids(a).length > 0 && ids(b).length > 0 && ids(a).every((x) => ids(b).every((y) => independence(register, x, y).independent));
  const list = [...new Set(sources)].filter((s) => ids(s).length);
  const grow = (picked, from) => {
    let best = picked.length;
    for (let i = from; i < list.length; i++) if (picked.every((p) => apart(p, list[i]))) best = Math.max(best, grow([...picked, list[i]], i + 1));
    return best;
  };
  return grow([], 0);
}
