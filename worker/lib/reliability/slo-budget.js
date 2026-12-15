// worker/lib/reliability/slo-budget.js — error-budget replay (#753 E1, part).
// ----------------------------------------------------------------------------
// Replays a synthetic error budget over a window. A service claim is withheld
// whenever the underlying measurement is incomplete for a window, and a
// transition is only emitted on a genuine state change. Pure functions; the
// suite replays spikes, long burns, sparse demand, missing windows and
// recovery against an independent calculation.
// ----------------------------------------------------------------------------

export const SLO_BUDGET_VERSION = "1.0.0";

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

/**
 * Recompute the budget ledger for a sequence of windows.
 *
 * @param {Window[]} windows
 * @param {object} cfg
 * @param {number} cfg.budget          total bad outcomes the period allows
 * @param {number} cfg.burnThreshold   bad-per-eligible ratio above which a window is "burning"
 * @returns {{transitions: Array, finalState: string, withheldClaims: number[]}}
 */
export function replayBudget(windows, { budget, burnThreshold }) {
  let remaining = budget;
  let state = WINDOW_STATE.HEALTHY;
  const transitions = [{ index: 0, from: null, to: state }];
  const withheldClaims = [];
  for (const w of windows) {
    let next;
    if (w.eligible == null || w.bad == null) {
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
  return { transitions, finalState: state, withheldClaims };
}

/**
 * A proposed service claim is only emitted for windows with complete
 * measurement. Incomplete windows contribute their index to withheldClaims and
 * no claim.
 */
export function claimForWindow(w) {
  if (w.eligible == null || w.bad == null || w.eligible === 0) return null;
  return { index: w.index, good: w.eligible - w.bad, eligible: w.eligible };
}
