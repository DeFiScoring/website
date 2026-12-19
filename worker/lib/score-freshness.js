// worker/lib/score-freshness.js — as_of and freshness for a wallet score, and
// exclusion of score inputs that are past their withhold budget (#146).
// ----------------------------------------------------------------------------
// Every label here comes from freshness() in worker/lib/freshness.js, the one
// place the budgets are compared; this module only reshapes its answer.
//
// scoreFreshness(asOf, now) gives the two additive response fields:
//   as_of      ISO-8601 time the score describes (null when unknown)
//   freshness  { dataset: "wallet_score", state, age_seconds,
//                stale_budget_seconds, budget }
// `state` is fresh | stale | expired | unknown-age | invalid-age.
// `stale_budget_seconds` is the wallet_score withhold budget, the same name
// the protocol route already uses for its last observed score.
//
// excludeExpiredInputs(pillars, inputs, now) takes the pillars of a score and
// a list of dated inputs ({ input, pillar, dataset, as_of }). An input that
// freshness() does not call usable (expired, unknown-age or invalid-age) is
// excluded: its pillar becomes a neutral placeholder (`real: false`, value 50,
// exactly as an input that did not answer), and the exclusion is listed with
// its reason. Coverage is recomputed from the result with coverageOf(), so it
// drops by the pillar's weight. A stale input is kept and listed as stale.
// Pure: nothing is fetched and the pillars passed in are not changed.
// Applied by computeWalletScore under candidate model 2026.12 only (owner
// decision 2026-12-19); the served 2026.11 does not call it. See
// EXCLUDES_EXPIRED_INPUTS in worker/lib/score.js.
// ----------------------------------------------------------------------------

import { freshness, withholdSeconds, STATUS_FOR } from './freshness.js';
import { coverageOf } from './score.js';

export const WALLET_SCORE_DATASET = 'wallet_score';

// Why an input was excluded, per freshness state (stable reason codes).
export const EXCLUSION_REASON = Object.freeze({
  expired: 'input_expired',
  'unknown-age': 'input_age_unknown',
  'invalid-age': 'input_age_invalid',
});

export const NEUTRAL_VALUE = 50;

/** { as_of, freshness } for a wallet score computed (or stored) at `asOf`. */
export function scoreFreshness(asOf, now = Date.now()) {
  const f = freshness('wallet_score', asOf, now);
  return {
    as_of: f.as_of,
    freshness: {
      dataset: WALLET_SCORE_DATASET,
      state: f.freshness,
      age_seconds: f.age_ms == null ? null : Math.floor(f.age_ms / 1000),
      stale_budget_seconds: withholdSeconds('wallet_score'),
      budget: f.budget,
    },
  };
}

/**
 * Exclude inputs past their withhold budget from a score's pillars.
 * Returns { pillars, coverage, inputs_excluded, inputs_stale }.
 */
export function excludeExpiredInputs(pillars, inputs = [], now = Date.now()) {
  const out = { ...(pillars || {}) };
  const excluded = [];
  const stale = [];
  for (const i of Array.isArray(inputs) ? inputs : []) {
    if (!i || !i.dataset) continue;
    const f = freshness(i.dataset, i.as_of, now);
    const row = { input: i.input || i.pillar || i.dataset, pillar: i.pillar || null, dataset: i.dataset, as_of: f.as_of, freshness: f.freshness };
    if (f.usable) {
      if (f.status) stale.push({ ...row, status: f.status });
      continue;
    }
    excluded.push({ ...row, status: STATUS_FOR[f.freshness], reason: EXCLUSION_REASON[f.freshness] });
    const p = i.pillar && out[i.pillar];
    if (p) {
      out[i.pillar] = {
        ...(p.weight != null ? { weight: p.weight } : {}),
        real: false,
        value: NEUTRAL_VALUE,
        excluded: EXCLUSION_REASON[f.freshness],
        rationale: `Input ${row.input} excluded (${f.freshness}, as of ${f.as_of ?? 'unknown'}) — neutral score.`,
      };
    }
  }
  return { pillars: out, coverage: coverageOf(out), inputs_excluded: excluded, inputs_stale: stale };
}
