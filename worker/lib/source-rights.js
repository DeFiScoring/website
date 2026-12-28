// worker/lib/source-rights.js — rights a source's terms give besides showing its data (#195, R6, R7, R11)
// ----------------------------------------------------------------------------
// `redistribution` in the licence register says where a value may be shown. It
// says nothing about four other uses, and a "yes" to one is not a "yes" to
// another. Each register row answers them separately, from terms somebody read:
//
//   derive          compute and publish scores, ranks and capitalizations from it
//   store_raw       keep the provider's response bytes (#196)
//   keep_after_end  keep what was stored once the licence has ended
//   model_training  fit or calibrate a model on it
//
// Fail-closed: a missing answer is `not_read`, and only `permitted` permits.
// An answer is evidence, not a grant: the row must also be in force, which
// needs the owner's decision. Contract: docs/data-contracts/source-licences.md.
// ----------------------------------------------------------------------------

import { effectiveState, licenceDate } from '../../assets/js/pro/source-licence.js';

export const RIGHTS = Object.freeze(['derive', 'store_raw', 'keep_after_end', 'model_training']);
/** not_read: nobody read the terms. unclear: read, and the text does not settle it. */
export const ANSWERS = Object.freeze(['not_read', 'unclear', 'refused', 'permitted']);

export const answerOf = (licence, right) => {
  const a = licence?.terms?.rights;
  const v = a && Object.hasOwn(a, right) ? a[right] : 'not_read';
  return ANSWERS.includes(v) ? v : 'not_read';
};

/** Problems with one row's `terms` (strings; [] when valid). A row without `terms` is valid: nothing was read. */
export function termsProblems(licence) {
  const t = licence?.terms;
  if (t === undefined || t === null) return [];
  if (typeof t !== 'object' || Array.isArray(t)) return ['terms is not an object'];
  const p = [];
  const rights = t.rights ?? {};
  for (const [k, v] of Object.entries(rights)) {
    if (!RIGHTS.includes(k)) p.push(`unknown right ${k}`);
    else if (!ANSWERS.includes(v)) p.push(`${k}: answer ${v}`);
  }
  const urls = Array.isArray(t.urls) ? t.urls : [];
  if (t.urls !== undefined && (!Array.isArray(t.urls) || urls.some((u) => typeof u !== 'string' || !u.startsWith('https://')))) p.push('terms.urls must be https links');
  if (t.read_on != null && licenceDate(t.read_on) === null) p.push('terms.read_on is not YYYY-MM-DD');
  // An answer without a page and a date is an assumption.
  if (Object.values(rights).some((v) => v !== 'not_read') && (!urls.length || licenceDate(t.read_on) === null)) p.push('a right is answered without a terms link and the date it was read');
  return p;
}

/**
 * May `right` be used under one licence at `now` (unix ms)?
 * Returns { permitted, reason }. `keep_after_end` is the one right that also
 * holds after the licence has expired or was terminated; that is its meaning.
 */
export function rightDecision(register, licenceId, right, now) {
  if (!RIGHTS.includes(right)) throw new TypeError(`unknown right ${right}`);
  if (!Number.isSafeInteger(now)) throw new TypeError('now (unix ms) is required');
  const licence = (register?.licences || []).find((l) => l.licence_id === licenceId);
  if (!licence) return { permitted: false, reason: 'licence_unknown' };
  const state = effectiveState(licence, now);
  const inForce = state === 'active' || state === 'expiring' || (right === 'keep_after_end' && (state === 'expired' || state === 'terminated'));
  if (!inForce) return { permitted: false, reason: `licence_${state}` };
  if (termsProblems(licence).length) return { permitted: false, reason: 'terms_invalid' };
  // A page dated ahead was not read yet.
  if (licence.terms?.read_on && licenceDate(licence.terms.read_on) > now) return { permitted: false, reason: 'terms_read_in_future' };
  const answer = answerOf(licence, right);
  return answer === 'permitted' ? { permitted: true, reason: null } : { permitted: false, reason: `right_${right}_${answer}` };
}
