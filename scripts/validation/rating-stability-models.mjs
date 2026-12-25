/* The #824 stability study on the models in this repository: the six asset
 * class modules with decide(), the wallet score's loan and portfolio pillars,
 * and loan health per collateral scope.
 *
 *   node scripts/validation/rating-stability-models.mjs [--write]
 *
 * Offline. Every input is a synthetic fixture and every class threshold is a
 * fixture value, because the published parameters are unset. So this shows how
 * the model code behaves at its cut-offs, not how any real subject would be
 * rated. The wallet pillar cut-offs are the ones in worker/lib/score.js.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerStudy, thresholdSweep, invariance, missingEvidence, correctionComparison, decimalText, setPath, RATING_STABILITY_VERSION } from './rating-stability.mjs';
import { Q } from '../../worker/lib/risk/liquidation-journal.js';
import { decide } from '../../worker/lib/asset-bands.js';
import * as native from '../../worker/lib/class-native.js';
import * as token from '../../worker/lib/class-protocol-token.js';
import * as rwa from '../../worker/lib/class-rwa.js';
import * as nft from '../../worker/lib/class-nft.js';
import * as derivative from '../../worker/lib/class-derivative.js';
import * as stable from '../../worker/lib/class-stablecoin.js';
import { pillarLoanReliability, pillarPortfolioHealth, SCORE_MODEL_VERSION } from '../../worker/lib/score.js';
import { scopeHealth } from '../../worker/lib/loan-health.js';
import * as fNative from '../../test/fixtures/class-native/networks.mjs';
import * as fToken from '../../test/fixtures/class-protocol-token/dossiers.mjs';
import * as fRwa from '../../test/fixtures/class-rwa/dossiers.mjs';
import * as fNft from '../../test/fixtures/class-nft/collections.mjs';
import * as fDer from '../../test/fixtures/class-derivative/positions.mjs';
import * as fStb from '../../test/fixtures/class-stablecoin/dossiers.mjs';

export const RECORD = 'docs/validation/risk/X4-824-real-models.json';
const DAY = 86400000;
const daysBefore = (as_of) => (v) => new Date(Date.parse(as_of) - Number(v) * DAY).toISOString();
const GATE = { gate_passed: true, model_state: 'active', coverage: 1, sources: 3, history_days: 60 };

/** { score, review_action, abstain, missing } from a class evaluation: the band is the action a reader acts on. */
function classResult(ev, toDecideInput, as_of, params) {
  const inp = ev.subject_state === 'assessable' ? toDecideInput(ev, { as_of, ...GATE }) : null;
  const d = inp && decide(inp, params);
  if (!d || d.state !== 'rated') return { score: null, review_action: 'withheld', abstain: true, missing: d ? d.reasons : [ev.reason ?? ev.subject_state] };
  return { score: d.overall.severity, review_action: d.label, abstain: false, missing: [] };
}
const reversed = (o) => (Array.isArray(o) ? o.map(reversed).reverse() : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, reversed(v)])) : o);
const twice = (xs) => xs.flatMap((x) => [x, structuredClone(x)]);

const RWA = fRwa.complete('rwa_a');
const evIndex = (factor) => RWA.evidence.findIndex((e) => e.factor === factor);
const crypto = fStb.FIXTURES.find((f) => f.id === 'crypto_ratio_breach').dossier;
const CRYPTO = { ...crypto, collateral: crypto.collateral.map((c) => ({ ...c, ratio: 1.9 })) };
const FIAT = fStb.FIXTURES.find((f) => f.id === 'fiat_ok').dossier;
const LST = fDer.FIXTURES.find((f) => f.id === 'lst_native').position;
const stb = (d) => { const ev = stable.evaluateStablecoin(d, fStb.FIXTURE_PARAMS, { as_of: fStb.AS_OF }); return classResult(ev, stable.toDecideInput, fStb.AS_OF, ev.group ? fStb.DECIDE_PARAMS(ev.group, stable.DIMENSIONS[ev.group].required) : {}); };
const wallet = (hf) => [{ chain: 'ethereum', protocols: [{ protocol: 'aave-v3', hasPosition: true, collateralUsd: 1000, debtUsd: 400, healthFactor: hf }] }];
const tokens = (top, total) => ({ success: true, portfolioFiat: total, activeChains: 1, chains: [{ tokens: [{ valueFiat: total * top }, ...Array.from({ length: 10 }, () => ({ valueFiat: total * (1 - top) / 10 }))] }] });
// One operator with this share of 100, the rest split over ten others.
const operators = (v) => [{ id: 'op_0', stake: Number(v) * 100 }, ...Array.from({ length: 10 }, (_, i) => ({ id: `op_${i + 1}`, stake: (1 - Number(v)) * 10 }))];
const inUnits = (d, k) => ({ ...d, supply: { ...d.supply, observations: d.supply.observations.map((o) => ({ ...o, circulating: o.circulating * k })) } });

/** Each model: how to run it, one clean case, equivalents of it, and the facts it cannot rate without. */
export const MODELS = {
  native: { run: (d) => classResult(native.evaluateNative(d, fNative.FIXTURE_PARAMS, { as_of: fNative.AS_OF }), native.toDecideInput, fNative.AS_OF, fNative.DECIDE_PARAMS), as_of: fNative.AS_OF, base: fNative.pos(),
    peers: [fNative.pow()], missing: ['consensus', 'concentration', 'liveness', 'custody', 'liquidity'],
    equivalents: { reordered: reversed, relabelled: (d) => ({ ...d, subject_id: 'blinded_b' }), redelivered: (d) => ({ ...d, concentration: { ...d.concentration, observations: twice(d.concentration.observations) } }) } },
  protocol_token: { run: (d) => classResult(token.evaluateProtocolToken(d, fToken.FIXTURE_PARAMS, { as_of: fToken.AS_OF }), token.toDecideInput, fToken.AS_OF, fToken.DECIDE_PARAMS), as_of: fToken.AS_OF, base: fToken.healthy('tok_a'),
    peers: [setPath(fToken.healthy('tok_b'), 'treasury.own_token_share', 0.5)], missing: ['supply', 'controls', 'treasury', 'incidents', 'liquidity'],
    equivalents: { reordered: reversed, relabelled: (d) => ({ ...d, subject_id: 'blinded_b' }), redelivered: (d) => ({ ...d, supply: { ...d.supply, observations: twice(d.supply.observations) } }), unit_converted: (d) => inUnits(d, 1000) } },
  rwa: { run: (d) => classResult(rwa.evaluateRwa(d, fRwa.FIXTURE_PARAMS, { as_of: fRwa.AS_OF }), rwa.toDecideInput, fRwa.AS_OF, fRwa.DECIDE_PARAMS), as_of: fRwa.AS_OF, base: RWA,
    peers: [], missing: rwa.FACTOR_GROUPS.map((f) => `evidence:${f}`), drop: (d, f) => ({ ...d, evidence: d.evidence.filter((e) => `evidence:${e.factor}` !== f) }),
    equivalents: { reordered: reversed, redelivered: (d) => ({ ...d, evidence: twice(d.evidence) }) } },
  nft: { run: (d) => classResult(nft.evaluateNftCollection(d, fNft.FIXTURE_PARAMS, { as_of: fNft.AS_OF }), nft.toDecideInput, fNft.AS_OF, fNft.DECIDE_PARAMS), as_of: fNft.AS_OF, base: fNft.healthy(),
    peers: [], missing: ['sales', 'holders', 'bids', 'metadata'],
    equivalents: { reordered: reversed, relabelled: (d) => ({ ...d, collection_id: 'blinded_b' }), redelivered: (d) => ({ ...d, sales: { ...d.sales, trades: twice(d.sales.trades) } }) } },
  derivative: { run: (d) => classResult(derivative.evaluatePosition(d, { edges: fDer.EDGES, ratings: fDer.RATINGS, P: fDer.FIXTURE_PARAMS, as_of: fDer.AS_OF }), derivative.toDecideInput, fDer.AS_OF, fDer.DECIDE_PARAMS), as_of: fDer.AS_OF, base: LST,
    peers: [setPath(LST, 'factors.counterparty.queue_days', 9)], missing: ['counterparty', 'slashing', 'depeg'], drop: (d, f) => ({ ...d, factors: Object.fromEntries(Object.entries(d.factors).filter(([k]) => k !== f)) }),
    equivalents: { reordered: reversed, unit_converted: (d) => ({ ...d, factors: { ...d.factors, slashing: { ...d.factors.slashing, operators: d.factors.slashing.operators.map((o) => ({ ...o, stake: o.stake * 1e6 })) } } }) } },
  stablecoin_crypto: { run: stb, as_of: fStb.AS_OF, base: CRYPTO, peers: [setPath(CRYPTO, `redemption.suspensions`, [{ start: fStb.hoursBefore(72), end: fStb.hoursBefore(24) }]), setPath(CRYPTO, `collateral.${CRYPTO.collateral.length - 1}.ratio`, 1.4)], missing: ['prices', 'collateral', 'redemption'],
    equivalents: { reordered: reversed, redelivered: (d) => ({ ...d, prices: twice(d.prices), collateral: twice(d.collateral) }) } },
  stablecoin_fiat: { run: stb, as_of: fStb.AS_OF, base: FIAT, peers: [], missing: ['prices', 'attestations', 'redemption'],
    equivalents: { reordered: reversed, redelivered: (d) => ({ ...d, prices: twice(d.prices), attestations: twice(d.attestations) }) } },
  wallet_loan_pillar: { run: (d) => { const r = pillarLoanReliability(d.chains); return { score: r.value, review_action: r.lowestHealthFactor !== null && r.lowestHealthFactor < 1 ? 'liquidation_penalty' : 'none', abstain: !r.real, missing: [] }; },
    base: { chains: wallet(2.5) }, peers: [{ chains: wallet(1.3) }, { chains: wallet(1.7) }], missing: ['positions'], drop: () => ({ chains: [] }),
    equivalents: { reordered: reversed, redelivered: (d) => ({ chains: twice(d.chains) }) } },
  wallet_portfolio_pillar: { run: (d) => { const r = pillarPortfolioHealth(tokens(Number(d.top_share), Number(d.total_usd))); return { score: r.value, review_action: 'none', abstain: !r.real, missing: [] }; },
    base: { top_share: 0.3, total_usd: 5000 }, peers: [{ top_share: 0.7, total_usd: 5000 }, { top_share: 0.5, total_usd: 100 }], missing: ['total_usd'], drop: (d) => ({ ...d, total_usd: 0 }), equivalents: {} },
  loan_scope: { run: (d) => { const s = scopeHealth(d.positions).scopes[0]; return { score: s?.health_factor == null ? null : Number(s.health_factor), review_action: s?.state ?? 'none', abstain: !s || s.state === 'unknown', missing: [] }; },
    base: { positions: [{ claim_id: 'c', account_id: 'a', protocol: 'p', scope: 'account', side: 'collateral', asset_id: 'x', value_usd: '2000', threshold: '0.8' }, { claim_id: 'd', account_id: 'a', protocol: 'p', scope: 'account', side: 'debt', asset_id: 'y', value_usd: '1000' }] },
    peers: [], missing: ['collateral price', 'debt price'], drop: (d, f) => ({ positions: d.positions.map((p) => (f.startsWith(p.side) ? { ...p, value_usd: null } : p)) }),
    equivalents: { reordered: reversed, redelivered: (d) => ({ positions: twice(d.positions) }), unit_converted: (d) => ({ positions: d.positions.map((p) => ({ ...p, value_usd: `${p.value_usd}00` })) }) } },
};

const T = (model, id, kind, field, value, epsilon, range, as = 'number') => ({ id: `${model}.${id}`, model, family: model, kind, field, value, epsilon, range, as });
const r = (low, high, step) => ({ low, high, step });
export const THRESHOLDS = [
  T('native', 'client_share', 'inferred_band', 'concentration.clients.shares.0.share', '0.66', '0.0001', r('0.4', '0.9', '0.05')),
  T('native', 'venue_share', 'inferred_band', 'liquidity.top_venue_share', '0.5', '0.0001', r('0.3', '0.7', '0.05')),
  T('native', 'consensus_age_days', 'evidence_age', 'consensus.as_of', '30', '0.01', r('5', '45', '5'), 'native_days_before'),
  T('protocol_token', 'timelock_seconds', 'inferred_band', 'controls.min_change_delay_seconds', '86400', '1', r('0', '172800', '21600')),
  T('protocol_token', 'protocol_owned_share', 'inferred_band', 'liquidity.protocol_owned_share', '0.5', '0.0001', r('0', '1', '0.1')),
  T('protocol_token', 'incident_review_age_days', 'evidence_age', 'incidents.reviewed_as_of', '90', '0.01', r('10', '120', '10'), 'protocol_token_days_before'),
  T('rwa', 'attestation_lapse_days', 'evidence_age', `evidence.${evIndex('reserve_attestation')}.document_date`, '120', '0.01', r('20', '140', '20'), 'rwa_days_before'),
  T('nft', 'metadata_age_days', 'evidence_age', 'metadata.as_of', '30', '0.01', r('1', '41', '10'), 'nft_days_before'),
  T('derivative', 'operator_share', 'inferred_band', 'factors.slashing.operators', '0.33', '0.0001', r('0.2', '0.6', '0.1'), 'operators'),
  T('derivative', 'depeg_age_days', 'evidence_age', 'factors.depeg.as_of', '7', '0.01', r('1', '10', '1'), 'derivative_days_before'),
  T('stablecoin_crypto', 'collateral_ratio', 'inferred_band', `collateral.${CRYPTO.collateral.length - 1}.ratio`, '1.5', '0.001', r('1.2', '1.9', '0.1')),
  T('stablecoin_fiat', 'attestation_age_days', 'evidence_age', 'attestations.0.date', '120', '0.01', r('20', '140', '20'), 'stablecoin_fiat_days_before'),
  ...[['1', 'hard_contractual'], ['1.25', 'inferred_band'], ['1.5', 'inferred_band'], ['2', 'inferred_band'], ['3', 'inferred_band']]
    .map(([v, k]) => T('wallet_loan_pillar', `health_factor_${v}`, k, 'chains.0.protocols.0.healthFactor', v, '0.001', r('0.5', '3.5', '0.25'))),
  ...['0.4', '0.6', '0.8', '0.95'].map((v) => T('wallet_portfolio_pillar', `top_share_${v}`, 'inferred_band', 'top_share', v, '0.0001', r('0.3', '1', '0.1'))),
  ...['50', '250', '1000', '10000'].map((v) => T('wallet_portfolio_pillar', `total_usd_${v}`, 'inferred_band', 'total_usd', v, '0.01', r(v, v, '1'))),
  T('loan_scope', 'debt_at_liquidation_line', 'hard_contractual', 'positions.1.value_usd', '1600', '0.01', r('1000', '2000', '100'), 'text'),
];
const AGE_RATIONALE = 'Evidence older than the maximum age on the model card is not used, so the rating is withheld on that day.';
const LINE_RATIONALE = 'The protocol may liquidate below this line. It is the protocol\'s rule, not a model choice.';
export const DISCONTINUITIES = THRESHOLDS.filter((t) => t.kind !== 'inferred_band').map((t) => ({ threshold: t.id, rationale: t.kind === 'evidence_age' ? AGE_RATIONALE : LINE_RATIONALE }));

const CONVERT = { number: (v) => Number(v), text: (v) => v, operators, ...Object.fromEntries(Object.entries(MODELS).filter(([, m]) => m.as_of).map(([k, m]) => [`${k}_days_before`, daysBefore(m.as_of)])) };

/**
 * Held-out cases around every inferred cut-off, fixed before any correction is
 * proposed. They are not the sweep's own probes. HELDOUT_HASH is the freeze:
 * change a case and compareCorrection() refuses to run.
 */
export const HELDOUT = THRESHOLDS.filter((t) => t.kind === 'inferred_band').flatMap((t) => [-20, -3, 3, 20].map((k) => ({ id: `${t.id}${k < 0 ? '' : '+'}${k}e`, model: t.model, field: t.field, as: t.as, value: decimalText(Q.of(t.value).add(Q.of(t.epsilon).mul(k))) })));
export const HELDOUT_HASH = 'sha256:7885795306c64bb07bc7788c325a96cfa40e18f62f9c5b6595ee85c500e3d678';
const heldoutRunner = (models) => (c) => models[c.model].run(setPath(models[c.model].base, c.field, CONVERT[c.as](c.value)));
/** Before and after a proposed correction, on the frozen cases. `after` has the shape of MODELS; the decision stays a reviewer's. */
export const compareCorrection = (after, { cases = HELDOUT, frozen_hash = HELDOUT_HASH } = {}) =>
  correctionComparison(cases.map((c) => ({ id: c.id, input: c })), heldoutRunner(MODELS), heldoutRunner({ ...MODELS, ...after }), { frozen_hash });

export function runStudy(models = MODELS) {
  const reg = registerStudy({ families: Object.fromEntries(Object.keys(MODELS).map((m) => [m, { tolerance: m === 'loan_scope' ? 0.001 : 1, materiality: 5 }])),
    baseline_model: `class fixtures and wallet score ${SCORE_MODEL_VERSION}`, thresholds: THRESHOLDS, discontinuities: DISCONTINUITIES,
    registered_at: '2026-12-24T00:00:00.000Z', data_cutoff: '2026-12-01T00:00:00.000Z' });
  const out = {};
  for (const [name, m] of Object.entries(models)) {
    const sweep = thresholdSweep(m.run, m.base, { ...reg, thresholds: reg.thresholds.filter((t) => t.model === name) }, { peers: m.peers, convert: CONVERT });
    const conclude = (x) => [x.score, x.review_action, x.abstain];
    out[name] = {
      base: m.run(m.base),
      sweeps: sweep.map(({ threshold, kind, below, at, above, steps, changes, discontinuous, discontinuity_registered, ok, sensitivity }) => ({ threshold, kind,
        probes: Object.fromEntries(Object.entries({ below, at, above }).map(([k, p]) => [k, { value: p.value, score: p.score, review_action: p.review_action, abstain: p.abstain, rank: p.rank }])),
        steps, changes, discontinuous, discontinuity_registered, ok, range: { points: sensitivity.points, score_min: sensitivity.score_min, score_max: sensitivity.score_max } })),
      invariance: invariance(m.run, m.base, Object.entries(m.equivalents).map(([id, apply]) => ({ id, apply })), conclude).map(({ relation, ok }) => ({ relation, ok })),
      missing: m.drop ? m.missing.map((f) => ({ field: f, ok: m.run(m.drop(m.base, f)).abstain === true })) : missingEvidence(m.run, m.base, m.missing).map(({ field, ok }) => ({ field, ok })),
    };
  }
  const open = Object.values(out).flatMap((m) => m.sweeps.filter((s) => !s.ok).map((s) => s.threshold));
  return { schema: 'rating-stability-study/1', harness: RATING_STABILITY_VERSION, synthetic: true,
    note: 'Synthetic fixtures. Class thresholds are fixture values: the published ones are unset. This is no statement about any real subject.',
    registration_hash: reg.registration_hash, registration: { data_cutoff: reg.data_cutoff, registered_at: reg.registered_at, families: reg.families, discontinuities: reg.discontinuities },
    heldout: { cases: HELDOUT.length, frozen_hash: HELDOUT_HASH }, models: out, unexplained_jumps: open, decision: { state: 'blocked_for_independent_reviewer', options: ['accept', 'revise', 'withhold'], subject: 'each entry in unexplained_jumps' } };
}
export const renderRecord = () => JSON.stringify(runStudy(), null, 1) + '\n';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = runStudy();
  if (process.argv.includes('--write')) fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../..', RECORD), renderRecord());
  for (const [n, m] of Object.entries(s.models)) {
    console.log(`${n}: ${JSON.stringify(m.base)}`);
    for (const w of m.sweeps) console.log(`  ${w.ok ? 'ok  ' : 'OPEN'} ${w.threshold} [${w.kind}] ${['below', 'at', 'above'].map((k) => `${w.probes[k].value}→${w.probes[k].score}/${w.probes[k].review_action}`).join('  ')}`);
    console.log(`  invariance ${m.invariance.map((i) => `${i.relation}:${i.ok}`).join(' ')} | missing ${m.missing.map((i) => `${i.field}:${i.ok}`).join(' ')}`);
  }
}
