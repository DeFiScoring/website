// Channel decisions shared by the Worker licence register and the browser's
// synthetic news register. Neither this module nor the fixture loads a feed.

export const CHANNELS = Object.freeze(['page', 'export', 'api']);
export const REDISTRIBUTION = Object.freeze({
  none: Object.freeze([]),
  display_only: Object.freeze(['page']),
  display_and_export: Object.freeze(['page', 'export']),
  api: Object.freeze(['page', 'export', 'api']),
});
export const EXPIRING_WINDOW_MS = 30 * 24 * 3600 * 1000;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const licenceDate = (date) => (typeof date === 'string' && DAY.test(date) ? Date.parse(date + 'T00:00:00Z') : null);

/** The licence's state at `now`, after applying its dates. */
export function effectiveState(licence, now) {
  if (!licence) return 'unknown';
  if (licence.state === 'rejected' || licence.state === 'terminated' || licence.state === 'proposed' || licence.state === 'under_review') return licence.state;
  if (!Number.isFinite(Number(now))) return 'unknown'; // no readable time: whether it has ended cannot be known, so it clears nothing
  const exp = licenceDate(licence.expires);
  if (exp !== null && now >= exp) return 'expired';
  const eff = licenceDate(licence.effective);
  if (eff === null || now < eff) return 'under_review';
  if (licence.state === 'expired') return 'expired';
  if (exp !== null && exp - now <= EXPIRING_WINDOW_MS) return 'expiring';
  return 'active';
}

/** Decision for one field (by its licence id) on one channel at `now`. */
export function fieldDecision(reg, licenceId, channel, now) {
  if (!CHANNELS.includes(channel)) return { decision: 'withheld', reason: `unknown channel ${channel}` };
  const licence = (reg?.licences || []).find((row) => row.licence_id === licenceId);
  if (!licence) return { decision: 'withheld', reason: 'licence_unknown' };
  const state = effectiveState(licence, now);
  if (state !== 'active' && state !== 'expiring') return { decision: 'withheld', reason: `licence_${state}`, licence_id: licenceId };
  if (!REDISTRIBUTION[licence.redistribution].includes(channel)) {
    return { decision: 'withheld', reason: `licence_${licence.redistribution}_excludes_${channel}`, licence_id: licenceId };
  }
  if (licence.attribution) return { decision: 'permitted_with_attribution', attribution: licence.attribution, licence_id: licenceId, state };
  return { decision: 'permitted', licence_id: licenceId, state };
}
