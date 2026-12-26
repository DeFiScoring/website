// worker/lib/price-acceptance.js — explicit price acceptance before any hold (#860, #861).
// ----------------------------------------------------------------------------
// A hosted AI run may reserve budget only against a price the member accepted.
// Two forms count as acceptance:
//
//   quote              one run: the member saw this exact quote (its digest is
//                      what the screen rendered) and confirmed it before expiry.
//   recurring_consent  a scheduled review (#861): the member confirmed a consent
//                      version naming the per-run maximum, the monthly AI
//                      ceiling and the price-book revision.
//
// The record is checked by PayerLedger.reserve(). It binds the member, the
// maximum, the price-book revision and the tariff revision; a hold above the
// accepted maximum, on another revision, for another member, or after expiry
// is refused. Nothing here charges, collects or calls a provider.
// ----------------------------------------------------------------------------

import { hashOf } from './pi-hash.js';
import { consentEndsAt, validateConsent } from './recurring-review.js';

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

/** Digest of the fields a person reads before accepting. Lines, models and rates included. */
export function quoteDigest(q) {
  return hashOf({
    payer_id: q.payer_id, book_id: q.book_id, rate_revision: q.rate_revision, tariff_multiplier: String(q.tariff_multiplier),
    plan_hash: q.plan_hash,
    lines: (q.lines || []).map((l) => ({ task: l.task, model: l.model, rates: l.rates_usd_per_m, max: l.maximum?.nano, est: l.estimate?.nano })),
    estimate: q.estimate?.nano, maximum: q.maximum?.nano, expires_at: q.expires_at,
  });
}

/**
 * acceptQuote(quote, { member_id, tariff_revision, now, confirmed, shown_digest })
 * `confirmed` must be the literal true (an explicit act, never a default) and
 * `shown_digest` must equal quoteDigest(quote): the price accepted is the price shown.
 */
export function acceptQuote(quote, { member_id, tariff_revision, now, confirmed, shown_digest }) {
  if (!quote || !quote.maximum) return fail('no_quote');
  if (confirmed !== true) return fail('not_confirmed');
  const digest = quoteDigest(quote);
  if (shown_digest !== digest) return fail('quote_changed_since_shown');
  const exp = Date.parse(quote.expires_at);
  if (!(now < exp)) return fail('quote_expired');
  if (quote.sufficient === false) return fail('insufficient_allowance', { offer: quote.offer ?? null });
  return {
    ok: true,
    acceptance: Object.freeze({
      kind: 'quote', ref: digest, member_id, payer_id: quote.payer_id, book_id: quote.book_id,
      ...(quote.plan_hash && { plan_hash: quote.plan_hash }),
      max_nano: String(quote.maximum.nano), rate_revision: quote.rate_revision, tariff_revision,
      accepted_at: now, expires_at: exp,
    }),
  };
}

/** acceptRecurring(consent, { member_id, tariff_revision, now, confirmed }) — one consent version. */
export function recurringDigest(c) {
  return hashOf({ consent_id: c.consent_id, version: c.version, payer_id: c.payer_id, book_id: c.book_id, book_version: c.book_version,
    models: [...c.models].sort(), data_categories: [...c.data_categories].sort(), rate_revision: c.rate_revision, max_per_run_nano: String(c.max_per_run_nano),
    period_ceiling_nano: String(c.period_ceiling_nano), weekday: c.weekday, local_time: c.local_time, timezone: c.timezone, end_date: c.end_date });
}

export function acceptRecurring(c, { member_id, tariff_revision, now, confirmed, shown_digest }) {
  if (confirmed !== true) return fail('not_confirmed');
  const validation = validateConsent(c);
  if (!validation.ok) return validation;
  const digest = recurringDigest(c);
  if (shown_digest != null && shown_digest !== digest) return fail('consent_changed_since_shown');
  const end = consentEndsAt(c);
  if (!Number.isFinite(end) || !(now < end)) return fail('consent_ended');
  return {
    ok: true,
    acceptance: Object.freeze({
      kind: 'recurring_consent', ref: `${c.consent_id}:v${c.version}`, consent_digest: digest, member_id, payer_id: c.payer_id, book_id: c.book_id,
      max_nano: String(c.max_per_run_nano), ceiling_id: ceilingIdFor(c), ceiling_nano: String(c.period_ceiling_nano),
      rate_revision: c.rate_revision, tariff_revision, accepted_at: now, expires_at: end,
    }),
  };
}

/** The ledger ceiling that holds a recurring consent's monthly AI spend, separate from interactive use. */
export function ceilingIdFor(c) { return `recurring:${c.consent_id}`; }

/**
 * Check an acceptance against a reservation scope. Returns null when it covers
 * the reservation, or the refusal code.
 */
export function acceptanceProblem(a, scope, now) {
  if (!a) return 'price_not_accepted';
  if (a.kind !== 'quote' && a.kind !== 'recurring_consent') return 'price_not_accepted';
  if (a.member_id !== scope.member_id) return 'acceptance_other_member';
  if (a.book_id !== undefined && scope.book_id !== undefined && a.book_id !== scope.book_id) return 'acceptance_other_book';
  if (a.payer_id !== undefined && scope.payer_id !== undefined && a.payer_id !== scope.payer_id) return 'acceptance_other_payer';
  if (a.rate_revision !== scope.rate_revision) return 'acceptance_other_revision';
  if (a.tariff_revision !== undefined && a.tariff_revision !== scope.tariff_revision) return 'acceptance_other_tariff';
  if (a.plan_hash !== undefined && a.plan_hash !== scope.plan_hash) return 'acceptance_other_plan';
  let max;
  try { max = BigInt(scope.max_nano); } catch { return 'invalid_max'; }
  if (max > BigInt(a.max_nano)) return 'above_accepted_maximum';
  if (a.kind === 'quote' && max !== BigInt(a.max_nano)) return 'quote_maximum_differs';
  if (a.kind === 'recurring_consent' && scope.ceiling_id !== a.ceiling_id) return 'recurring_outside_its_ceiling';
  if (!(a.accepted_at <= now)) return 'acceptance_in_future';
  if (!(now < a.expires_at)) return 'acceptance_expired';
  return null;
}
