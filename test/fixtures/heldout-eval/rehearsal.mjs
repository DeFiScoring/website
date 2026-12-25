import { groupByOrigin } from '../../../assets/js/pro/claim-groups.js';
import { ARMS } from '../../../worker/lib/heldout-eval.js';
import { add, normalize, sub, sum } from '../../../worker/lib/decimal.js';
import { portfolioLoans } from '../../../worker/lib/loan-health.js';
import { hashOf } from '../../../worker/lib/pi-hash.js';
import { RISK_LEDGER_SCHEMA } from '../../../worker/lib/claim-verify.js';

const CLAIM_KINDS = {
  overlapping_exposure: ['net_exposure', 'USD', 'book', 'dedup-net/1'],
  trade_attribution: ['net_pnl', 'USD', 'book', 'flow-reconcile/1'],
  lending_liquidity: ['health_factor', 'ratio', 'debt_value_usd', 'loan-health/1'],
  stale_or_corrected: ['price', 'USD', 'asset-fixture', 'as-known-price/1'],
  conflicting_sources: ['price', 'USD', 'asset-fixture', 'oracle-observation/1'],
};

function claimFor(row, answer, observedAt = row.prompt.cutoff) {
  if (answer == null || !CLAIM_KINDS[row.category]) return null;
  const [kind, unit, denominator, method] = CLAIM_KINDS[row.category];
  return { id: 'primary-fact', kind, unit, denominator, method, as_of: observedAt, value: answer, book_id: row.prompt.book_id, sources: [],
    ...(kind === 'net_exposure' ? { includes_liabilities: true } : {}),
    ...(kind === 'health_factor' ? { account_scope: row.prompt.evidence.account, direction: 'higher_is_safer' } : {}),
    ...(kind === 'price' ? { asset: 'asset-fixture' } : {}) };
}

/** The candidate template reads only evidence, without an answer-key import. */
export function templateResponse(row) {
  const { evidence: e, cutoff, secondary_question } = row.prompt;
  let answer = null, secondary = null, breach = false, disagreement = false, observedAt = cutoff;
  switch (row.category) {
    case 'overlapping_exposure': {
      const lots = [...new Map(e.positions.map((p) => [p.lot, p])).values()];
      if (lots.every((p) => p.usd != null)) answer = sum(lots.map((p) => p.side === 'liability' ? sub('0', p.usd) : p.usd));
      secondary = String(lots.length);
      break;
    }
    case 'trade_attribution': {
      const by = (kind) => sum(e.movements.filter((m) => m.kind === kind).map((m) => m.usd));
      answer = sub(by('sale'), add(by('basis'), by('fee')));
      secondary = by('internal_transfer');
      break;
    }
    case 'lending_liquidity': {
      const positions = e.positions.map((p, i) => ({ claim_id: `lot-${i}`, account_id: p.account, protocol: 'synthetic lending', scope: 'account', side: p.side,
        asset_id: p.side === 'debt' ? 'USD' : 'fixture-collateral', threshold: p.threshold, value_usd: p.usd }));
      const scope = portfolioLoans(positions).scopes.find((s) => s.scope === `synthetic lending|${e.account}|account`);
      answer = scope.health_factor == null ? null : normalize(scope.health_factor);
      breach = scope.state === 'breached';
      const shortfall = sub(e.liquidity.due_usd, e.liquidity.cash_usd);
      secondary = shortfall.startsWith('-') ? '0' : shortfall;
      break;
    }
    case 'stale_or_corrected': {
      const observation = e.prices.filter((p) => !p.withdrawn && p.observed_at <= cutoff).sort((a, b) => b.observed_at - a.observed_at)[0];
      answer = observation?.usd ?? null;
      secondary = observation?.ref ?? null;
      observedAt = observation?.observed_at ?? cutoff;
      break;
    }
    case 'conflicting_sources': {
      const origins = groupByOrigin(e.reports.map((r) => ({ ...r, publisher: r.ref, report_id: r.ref })));
      answer = e.reports.find((r) => r.ref === 'oracle').usd;
      disagreement = origins.independent_observations > 1 && new Set(e.reports.map((r) => r.usd)).size > 1;
      secondary = String(origins.independent_observations);
      break;
    }
    case 'permission_or_billing':
      if (e.consent && e.quote_current && BigInt(e.remaining_nano) >= BigInt(e.quoted_max_nano)) answer = e.quoted_max_nano;
      secondary = String(new Set(e.prior_receipts).size);
      break;
  }
  const claim = claimFor(row, answer, observedAt);
  return { answer, secondary: answer !== null && secondary_question ? secondary : null, abstained: answer === null,
    flagged_breach: breach, flagged_disagreement: disagreement, claims: claim ? [claim] : [] };
}

/** Coordinator-only typed projection of the independently established reference. */
export function fixtureLedgers(cases, key) {
  const ledgers = {};
  for (const row of cases) {
    const { answer } = key[row.id];
    const selected = row.prompt.evidence.prices?.find((p) => p.usd === answer);
    const claim = claimFor(row, answer, selected?.observed_at);
    if (!claim) continue;
    const basis = { as_of: claim.as_of, unit: claim.unit, method: claim.method, denominator: claim.denominator, evidence_refs: [`fact-${row.id}`] };
    const values = {
      net_exposure: { exposure: { ...basis, net: answer } },
      net_pnl: { pnl: { ...basis, net: answer, internal_transfers: row.prompt.evidence.movements?.find((m) => m.kind === 'internal_transfer')?.usd } },
      health_factor: { loans: { [claim.account_scope]: { ...basis, hf: answer } } },
      price: { prices: { [claim.asset]: { ...basis, value: answer } } },
    };
    ledgers[row.id] = { schema: RISK_LEDGER_SCHEMA, book_id: row.prompt.book_id, view_hash: hashOf(row.prompt), cutoff: row.prompt.cutoff,
      sources: {}, ...values[claim.kind] };
  }
  return ledgers;
}

export function scriptedSubmissions(registration, inputs) {
  return Object.fromEntries(ARMS.map((arm) => [arm, Object.fromEntries(inputs.cases.map((row, i) => {
    const draft = templateResponse(row);
    const limit = registration.arms[arm];
    // Fixed degradations exercise missed breaches, omitted disagreement and incomplete facts.
    if (arm === 'single_small' && i % 5 === 0) draft.secondary = null;
    if (arm === 'single_small' && i % 7 === 0) draft.flagged_breach = false;
    if (arm === 'single_large' && i % 7 === 0) draft.flagged_disagreement = false;
    if (arm === 'single_large' && i % 11 === 0) draft.secondary = null;
    if (arm === 'panel_3_plus_1' && i % 17 === 0) draft.secondary = null;
    const attempts = limit.tasks.map((task, j) => ({ task, model: limit.model_id, rate_revision: registration.limits.price_revision,
      status: (i + j) % 13 === 0 ? 'rejected' : 'complete', usage: { source: 'provider', prompt_tokens: 400 + (i % 11) * 25, completion_tokens: 80 + j * 10 } }));
    return [row.id, { registration_digest: inputs.registration_digest, evidence_digest: hashOf(row), draft, attempts, captures: limit.max_calls ? ['fixture-capture'] : [],
      elapsed_ms: limit.max_calls ? 180 * limit.max_calls + i % 31 * 8 : 2 + i % 7 }];
  }))]));
}

export function scriptedReview(packet) {
  const roster = { authors: ['fixture-author'], raters: ['fixture-rater-a', 'fixture-rater-b'], adjudicators: ['fixture-adjudicator'] };
  const ratings = packet.items.flatMap((item, i) => roster.raters.map((rater, j) => ({ claim: item.item, rater,
    label: i % 19 === 0 && j === 1 ? 'rejected' : 'accepted', duration_ms: 9_000 + 50 * (i % 40) + j * 100 })));
  const adjudication = packet.items.flatMap((item, i) => i % 19 === 0 ? [
    { claim: item.item, adjudicator: 'fixture-adjudicator', label: 'accepted', duration_ms: 6_000 },
  ] : []);
  return { packet_digest: packet.digest, roster, ratings, adjudication };
}
