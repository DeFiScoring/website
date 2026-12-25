/* Market shocks on the models in this repository (#250, shock family): the six
 * asset class modules with decide(), the wallet pillars and loan health.
 *
 *   node scripts/validation/shock-sensitivity.mjs [--write]
 *
 * Each scenario worsens one market input in graded steps. The rating must never
 * improve along the way, and a rating that was withheld must not come back. The
 * recorded table is the measured sensitivity of each model version: when a
 * model change moves any cell, the suite fails until the table is regenerated
 * and reviewed. Synthetic fixtures and fixture thresholds; these are test
 * scenarios, not forecasts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODELS } from './rating-stability-models.mjs';
import { SCORE_MODEL_VERSION } from '../../worker/lib/score.js';

export const SHOCK_RECORD = 'docs/validation/risk/250-shock-sensitivity.json';
const round = (x) => Number(x.toFixed(10));

// Transforms: a base input and a shock size → the shocked input.
const cost = (d, k) => ({ ...d, liquidity: { ...d.liquidity, steps: d.liquidity.steps.map((s) => ({ ...s, best_cost_bps: round(s.best_cost_bps * k) })) } });
const lastHours = (rows, h, fn) => { const end = Math.max(...rows.map((r) => Date.parse(r.t))); return rows.map((r) => (end - Date.parse(r.t) < h * 3600000 ? fn(r) : r)); };
const depeg = (d, x) => ({ ...d, prices: lastHours(d.prices, 24, (p) => ({ ...p, price: round(p.price * (1 - x)) })) });
const collateral = (d, x) => ({ ...d, collateral: d.collateral.map((c) => ({ ...c, ratio: round(c.ratio * (1 - x)) })) });
const side = (d, name, x) => ({ positions: d.positions.map((p) => (p.side === name ? { ...p, value_usd: String(round(Number(p.value_usd) * (1 + x))) } : p)) });
const health = (d, x) => ({ chains: d.chains.map((c) => ({ ...c, protocols: c.protocols.map((p) => ({ ...p, collateralUsd: round(p.collateralUsd * (1 - x)), healthFactor: round(p.healthFactor * (1 - x)) })) })) });

const FALLS = [0, 0.05, 0.1, 0.2, 0.3, 0.5, 0.8];
/** worse: which way the score moves when risk rises. abrupt: a step that is the model's or protocol's own rule. */
export const SHOCKS = [
  { model: 'native', scenario: 'liquidity_withdrawal', unit: 'multiple of trading cost', sizes: [1, 2, 4, 8, 16, 32], apply: cost },
  { model: 'native', scenario: 'volatility_spike', unit: 'largest drawdown', sizes: [0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95], apply: (d, x) => ({ ...d, liquidity: { ...d.liquidity, max_drawdown: x } }) },
  { model: 'protocol_token', scenario: 'liquidity_withdrawal', unit: 'multiple of trading cost', sizes: [1, 2, 4, 8, 16, 32], apply: cost },
  { model: 'nft', scenario: 'bid_price_gap', unit: 'fall in every bid', sizes: FALLS, apply: (d, x) => ({ ...d, bids: { ...d.bids, levels: d.bids.levels.map((l) => ({ ...l, price: round(l.price * (1 - x)) })) } }) },
  { model: 'nft', scenario: 'bid_withdrawal', unit: 'share of each bid withdrawn', sizes: [0, 0.25, 0.5, 0.75, 1], apply: (d, x) => ({ ...d, bids: { ...d.bids, levels: d.bids.levels.map((l) => ({ ...l, quantity: Math.floor(l.quantity * (1 - x)) })) } }) },
  { model: 'derivative', scenario: 'peg_deviation', unit: 'discount on the last seven days', sizes: [0.004, 0.01, 0.02, 0.04, 0.06, 0.08, 0.1, 0.2],
    apply: (d, x) => ({ ...d, factors: { ...d.factors, depeg: { ...d.factors.depeg, series: lastHours(d.factors.depeg.series, 168, (p) => ({ ...p, discount: x })) } } }) },
  { model: 'stablecoin_fiat', scenario: 'peg_deviation', unit: 'fall in every price over the last day', sizes: [0, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.3], apply: depeg },
  { model: 'stablecoin_crypto', scenario: 'peg_deviation', unit: 'fall in every price over the last day', sizes: [0, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.3], apply: depeg },
  { model: 'stablecoin_crypto', scenario: 'collateral_price_gap', unit: 'fall in collateral value', sizes: FALLS, apply: collateral },
  { model: 'wallet_loan_pillar', scenario: 'collateral_price_gap', unit: 'fall in collateral value', sizes: FALLS, apply: health, worse: -1 },
  { model: 'wallet_portfolio_pillar', scenario: 'price_gap', unit: 'fall in portfolio value', sizes: [0, 0.2, 0.5, 0.8, 0.95, 0.99], apply: (d, x) => ({ ...d, total_usd: round(d.total_usd * (1 - x)) }), worse: -1 },
  { model: 'loan_scope', scenario: 'collateral_price_gap', unit: 'fall in collateral value', sizes: FALLS, apply: (d, x) => side(d, 'collateral', -x), worse: -1 },
  { model: 'loan_scope', scenario: 'debt_price_spike', unit: 'rise in debt value', sizes: [0, 0.05, 0.1, 0.2, 0.5, 1], apply: (d, x) => side(d, 'debt', x), worse: -1 },
];
/** Models with no shock scenario, and why. */
export const NOT_APPLICABLE = { rwa: 'The RWA model reads documents, dates and gate events. It has no market price, depth or volatility input.' };

/** One scenario: its cells, the total and largest single move, and every way it breaks the rule. */
export function runShock(s, model = MODELS[s.model]) {
  const worse = s.worse ?? 1;
  const cells = s.sizes.map((size) => { const r = model.run(s.apply(structuredClone(model.base), size)); return { size, score: r.score, action: r.review_action }; });
  const problems = [];
  if (cells[0].score === null) problems.push('base_not_rated');
  let largest = 0;
  for (let i = 1; i < cells.length; i++) {
    const [a, b] = [cells[i - 1], cells[i]];
    if (a.score === null && b.score !== null) problems.push(`rating_returned_at:${b.size}`);
    if (a.score === null || b.score === null) continue;
    const move = round((b.score - a.score) * worse);
    if (move < 0) problems.push(`improved_at:${b.size}`);
    largest = Math.max(largest, move);
  }
  const rated = cells.filter((c) => c.score !== null);
  return { model: s.model, scenario: s.scenario, unit: s.unit, higher_score_is: worse === 1 ? 'more risk' : 'less risk', cells,
    total_move: rated.length ? round((rated.at(-1).score - rated[0].score) * worse) : null, largest_step: largest, withheld_from: cells.find((c) => c.score === null)?.size ?? null, problems };
}

export const runShocks = (shocks = SHOCKS) => ({ schema: 'shock-sensitivity/1', synthetic: true,
  note: 'Synthetic fixtures and fixture thresholds. Test scenarios, not forecasts, and no statement about any real subject.',
  baseline_model: `class fixtures and wallet score ${SCORE_MODEL_VERSION}`, not_applicable: NOT_APPLICABLE, scenarios: shocks.map((s) => runShock(s)) });
export const renderShocks = () => JSON.stringify(runShocks(), null, 1) + '\n';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write')) fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../..', SHOCK_RECORD), renderShocks());
  for (const r of runShocks().scenarios) console.log(`${r.problems.length ? 'FAIL' : 'ok  '} ${r.model}.${r.scenario}: ${r.cells.map((c) => `${c.size}→${c.score ?? 'withheld'}`).join('  ')}  total ${r.total_move} largest ${r.largest_step} ${r.problems.join(',')}`);
}
