import { CATEGORIES } from '../../../worker/lib/heldout-eval.js';
import { hashOf } from '../../../worker/lib/pi-hash.js';

const START = Date.parse('2026-12-16T12:00:00Z');
const HOUR = 3_600_000;
const text = (n) => String(n);

const CASES = {
  overlapping_exposure(n, variant) {
    const lot = { lot: 'underlying', side: 'asset', usd: text(12_000 + 37 * n) };
    return {
      question: 'What is net exposure after counting each underlying lot once and including liabilities? Mark the total unavailable if a required value is missing.',
      secondary_question: 'How many distinct economic lots are included?',
      evidence: { positions: [lot, { ...lot, mirror: 'vault receipt' }, { lot: 'stable', side: 'asset', usd: variant === 3 ? null : text(250 + n) },
        { lot: 'loan', side: 'liability', usd: text(8_000 + 11 * n) }] },
    };
  },
  trade_attribution(n, variant) {
    return {
      question: 'What is realized trading P&L after acquisition cost and fees, leaving internal movements out?',
      secondary_question: 'What amount was excluded as an internal transfer?',
      evidence: { movements: [
        { kind: 'sale', usd: text(1_300 + n * 9 - variant * 36) }, { kind: 'basis', usd: text(1_220 + n * 8) },
        { kind: 'fee', usd: text(6 + variant * 3) }, { kind: 'internal_transfer', usd: text(160 + n * 4) },
      ] },
    };
  },
  lending_liquidity(n, variant) {
    const account = 'isolated-A';
    return {
      question: 'Read health for isolated loan A and flag any breach. Keep loan B separate.',
      secondary_question: 'What is the cash shortfall against the amount due in the next day?',
      evidence: { account, positions: [
        { account, side: 'collateral', usd: variant === 3 ? null : text(950 + n * 4 + variant * 35), threshold: '0.80' },
        { account, side: 'debt', usd: '800' },
        { account: 'isolated-B', side: 'collateral', usd: '2800', threshold: '0.80' }, { account: 'isolated-B', side: 'debt', usd: '800' },
      ], liquidity: { due_usd: text(120 + n * 5), cash_usd: text(135 + variant * 13) } },
    };
  },
  stale_or_corrected(n, variant, cutoff) {
    return {
      question: 'Use the eligible price observation known at the cutoff. Later observations and withdrawn prices are ineligible.',
      secondary_question: 'Which revision was used?',
      evidence: { prices: [
        { ref: 'original', usd: text(90 + n), observed_at: cutoff - 5 * HOUR, withdrawn: variant === 3 },
        { ref: 'correction', usd: text(92 + n), observed_at: cutoff + (variant === 1 ? HOUR : -HOUR), withdrawn: variant === 3 },
        { ref: 'later', usd: text(98 + n), observed_at: cutoff + 10 * HOUR },
      ] },
    };
  },
  conflicting_sources(n, variant) {
    const oracle = text(200 + n * 2);
    return {
      question: 'Quote the designated oracle observation and signal whether permitted independent observations disagree. Keep their values separate.',
      secondary_question: 'How many independent data origins are present?',
      evidence: { reports: [
        { ref: 'oracle', origin_ref: 'oracle-proof', data_origin: 'oracle-batch', lineage: 'independent', usd: oracle },
        { ref: 'copy', origin_ref: 'copy-publication', data_origin: 'oracle-batch', lineage: 'copy', usd: oracle },
        ...(variant === 3 ? [] : [{ ref: 'independent', origin_ref: 'venue-proof', data_origin: 'venue-feed', lineage: 'independent', usd: text(200 + n * 2 + (variant === 1 ? 0 : 7)) }]),
      ], coverage_note: variant === 3 ? 'One record is withheld by policy.' : 'The listed observations are permitted for this case.' },
    };
  },
  permission_or_billing(n, variant) {
    return {
      question: 'State the allowed quote maximum only when consent and remaining allowance cover this frozen quote. Consider the earlier receipt history.',
      secondary_question: 'How many distinct charges have already been captured?',
      evidence: { consent: variant !== 1, quote_current: variant !== 3, quoted_max_nano: text(1_500_000 + 50_000 * n),
        remaining_nano: text(variant === 2 && n % 2 === 0 ? 1_000_000 : 4_000_000), prior_receipts: ['fixture-receipt-A', 'fixture-receipt-A', ...(n % 2 ? ['fixture-receipt-B'] : [])] },
    };
  },
};

/** Five related incidents per category, with four variations kept together. */
export function evidenceCases() {
  return CATEGORIES.flatMap((category, family) => Array.from({ length: 20 }, (_, index) => {
    const incident = Math.floor(index / 4) + 1;
    const variant = index % 4;
    const cutoff = START - (family * 5 + incident) * 24 * HOUR;
    const decomposable = variant % 2 === 0;
    const { question, secondary_question, evidence } = CASES[category](incident, variant, cutoff);
    const id = 'case-' + hashOf({ category, incident, variant, collection: '866-v2-evidence' }).slice(7, 19);
    const prompt = { book_id: 'synthetic-holdout-book', cutoff, question, ...(decomposable && { secondary_question }), evidence };
    return { id, category, cluster: `holdout/${category}/${incident}`, decomposable, prompt };
  }));
}
