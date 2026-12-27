// worker/lib/reliability/slo-budget.js — error-budget replay (#753 E1, part).
// ----------------------------------------------------------------------------
// Replays a synthetic error budget over a window. A service claim is withheld
// whenever the underlying measurement is incomplete for a window, and a
// transition is only emitted on a genuine state change. Pure functions; the
// suite replays spikes, long burns, sparse demand, missing windows and
// recovery against an independent calculation.
// ----------------------------------------------------------------------------

export const SLO_BUDGET_VERSION = "1.1.0";

export const WINDOW_STATE = Object.freeze({
  HEALTHY: "healthy",
  BURNING: "burning",       // consuming budget faster than allowed
  EXHAUSTED: "exhausted",   // budget spent
  UNKNOWN: "unknown",       // measurement incomplete → claim withheld
});

/**
 * One window of measurement.
 * @typedef {object} Window
 * @property {number} index         slot index in the replay
 * @property {number|null} eligible eligible requests in the window (null = window missing)
 * @property {number|null} bad      bad outcomes (null = unknown)
 */

// Counts that can be right: whole, not negative, no more bad or unknown than eligible. A window with any
// request of unknown outcome is not completely measured.
const count = (n) => Number.isInteger(n) && n >= 0;
const measured = (w) => count(w?.eligible) && count(w.bad) && w.bad <= w.eligible && (w.unknown == null || w.unknown === 0);

/**
 * Recompute the budget ledger for a sequence of windows.
 *
 * @param {Window[]} windows
 * @param {object} cfg
 * @param {number} cfg.budget          total bad outcomes the period allows
 * @param {number} cfg.burnThreshold   bad-per-eligible ratio above which a window is "burning"
 * @returns {{transitions: Array, finalState: string, withheldClaims: number[], periodClaim: object|null, budgetRemainingAtMost: number}}
 *   finalState is the state of the last window. It says nothing about the
 *   period: periodClaim does, and it is null when any window was not measured
 *   or there was no demand at all.
 */
export function replayBudget(windows, { budget, burnThreshold }) {
  let remaining = budget;
  let state = WINDOW_STATE.HEALTHY;
  const transitions = [{ index: 0, from: null, to: state }];
  const withheldClaims = [];
  for (const w of windows) {
    let next;
    if (!measured(w)) {
      next = WINDOW_STATE.UNKNOWN;      // never claim health on incomplete measurement
      withheldClaims.push(w.index);
    } else if (w.eligible === 0) {
      next = state;                     // no demand: state carries over, not a burn
    } else {
      remaining -= w.bad;
      // Zero remaining is spent. A later error-free window does not restore it.
      if (remaining <= 0) next = WINDOW_STATE.EXHAUSTED;
      else if (w.bad / w.eligible > burnThreshold) next = WINDOW_STATE.BURNING;
      else next = WINDOW_STATE.HEALTHY;
    }
    if (next !== state) { transitions.push({ index: w.index, from: state, to: next }); state = next; }
  }
  const total = windows.filter(measured).reduce((s, w) => ({ eligible: s.eligible + w.eligible, bad: s.bad + w.bad }), { eligible: 0, bad: 0 });
  const periodClaim = withheldClaims.length || !total.eligible ? null
    : { good: total.eligible - total.bad, eligible: total.eligible, within_budget: remaining > 0 };
  return { transitions, finalState: state, withheldClaims, periodClaim, budgetRemainingAtMost: remaining };
}

/**
 * A proposed service claim is only emitted for windows with complete
 * measurement. Incomplete windows contribute their index to withheldClaims and
 * no claim.
 */
export function claimForWindow(w) {
  if (!measured(w) || w.eligible === 0) return null;
  return { index: w.index, good: w.eligible - w.bad, eligible: w.eligible };
}
