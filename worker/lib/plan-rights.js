// worker/lib/plan-rights.js — monthly plan rights vs legacy AI allowances vs
// metered Workers AI vs Pro reporting (#856). Hosted runs are behind flag `plan_rights_v2`.
// ----------------------------------------------------------------------------
// One decision function answers "may this account do X, and what does it
// consume?" for six account kinds. Three kinds of consumption never mix:
//
//   none               deterministic work: cache hits, scenarios, alerts, MCP
//                      reads, local files, report save/export. Zero inference.
//   legacy_allowance   the existing daily explanation allowance
//                      (TIERS[*].limits["ai.explain.day"]). Not rebilled.
//   metered_usage      a hosted specialist run. Separate opt-in, its own
//                      budget reservation (#858), never included in a plan.
//
// Personal reports follow their own switch, `pro_reports`, shared with
// capabilities.js and the pricing table (#1019). Off, decisions match the public
// table (PDF export on Plus and above). On, solo Pro gets personal report save
// and PDF/CSV/JSON export, as #774 intends. Nothing here changes a price, a
// subscription row or a provider setting; payments stay disabled.
// The whole contract: docs/data-contracts/entitlements.md.
// ----------------------------------------------------------------------------

import { TIERS } from './tiers.js';
import { hashOf } from './pi-hash.js';
import { planKindForTier, subscriptionTierForKind } from '../../assets/js/pro/plan-kinds.js';
import { personalReportOffer } from '../../assets/js/pro/personal-report-rights.js';
import { walletCapacity } from '../../assets/js/pro/wallet-capacity.js';

export const ACCOUNT_KINDS = Object.freeze(['free', 'pro', 'plus', 'organization', 'expired', 'restricted']);
export const CONSUMPTION = Object.freeze(['none', 'legacy_allowance', 'metered_usage']);

// Actions that can never consume a paid inference token, whatever the plan.
export const NON_INFERENCE = Object.freeze(['cache_hit', 'deterministic_scenario', 'alert_evaluation', 'mcp_read',
  'local_file_export', 'anonymous_export', 'report_save', 'report_export_pdf', 'report_export_csv', 'report_export_json', 'view_history']);

/** Account kind for a kind or a stored subscription tier ("enterprise" is "organization"). */
const kindFor = (name) => planKindForTier(name) ?? name;
const tierOf = (kind) => kind === 'expired' || kind === 'restricted' ? 'free' : subscriptionTierForKind(kindFor(kind));

const REPORT_ACTIONS = ['report_save', 'report_export_pdf', 'report_export_csv', 'report_export_json'];

function reportRight(kind, action, flags, ctx) {
  if (kind === 'restricted') return { allowed: false, reason: 'account_restricted' };
  if (kind === 'expired') {
    // History is preserved: saved reports stay exportable, nothing new is created.
    if (action === 'report_save') return { allowed: false, reason: 'subscription_expired' };
    return ctx.existing_report ? { allowed: true, reason: 'existing_report_portability' } : { allowed: false, reason: 'subscription_expired' };
  }
  return personalReportOffer(kind, { flags, pdf: action === 'report_export_pdf' });
}

/**
 * decide(kind, action, ctx) → { allowed, consumes, inference_tokens, reason, needs }
 * ctx: { flag (plan_rights_v2: hosted runs), flags: { pro_reports } (personal reports),
 *        ai_balance_nano, hosted_opt_in, reservation_ok, legacy_used_today,
 *        phase?, entitlement_scope?, authority_version?,
 *        reviewer_seat, existing_report }
 */
export function decide(accountKind, action, ctx = {}) {
  const kind = kindFor(accountKind);
  if (!ACCOUNT_KINDS.includes(kind)) return { allowed: false, consumes: 'none', inference_tokens: 0, reason: 'unknown_account' };
  const flag = ctx.flag === true;
  const base = (allowed, consumes, reason, extra = {}) => ({ allowed, consumes, inference_tokens: consumes === 'none' ? 0 : null, reason, ...extra });

  if (REPORT_ACTIONS.includes(action)) {
    const r = reportRight(kind, action, ctx.flags, ctx);
    // A personal report never needs AI balance or a reviewer seat.
    return base(r.allowed, 'none', r.reason);
  }
  if (action === 'anonymous_export') return base(true, 'none', 'existing_public_export');
  if (action === 'local_file_export') return base(kind !== 'restricted', 'none', kind === 'restricted' ? 'account_restricted' : 'existing_local_export');
  if (action === 'view_history') return base(true, 'none', 'history_preserved');
  if (['cache_hit', 'deterministic_scenario', 'alert_evaluation', 'mcp_read'].includes(action)) {
    if (kind === 'restricted' && action !== 'cache_hit') return base(false, 'none', 'account_restricted');
    const allowed = action !== 'alert_evaluation' || (TIERS[tierOf(kind)].limits['alerts.rules'] > 0 && kind !== 'expired');
    return base(allowed, 'none', allowed ? 'deterministic_no_inference' : 'plan_has_no_alerts',
      action === 'mcp_read' ? { host_fees: 'possible, charged by the host, not DeFi Scoring' } : {});
  }
  if (action === 'legacy_explanation') {
    if (kind === 'restricted' || kind === 'expired') return base(false, 'legacy_allowance', 'not_entitled');
    const limit = TIERS[tierOf(kind)].limits['ai.explain.day'];
    const used = ctx.legacy_used_today === undefined ? 0 : ctx.legacy_used_today;
    if (limit <= 0) return base(false, 'legacy_allowance', 'plan_has_no_explanations');
    if (!Number.isSafeInteger(used) || used < 0) return base(false, 'legacy_allowance', 'daily_allowance_unknown');
    if (used >= limit) return base(false, 'legacy_allowance', 'daily_allowance_used', { never: 'falls back to metered usage' });
    return base(true, 'legacy_allowance', 'daily_allowance', { remaining_after: limit - used - 1 });
  }
  if (action === 'hosted_specialist_run') {
    if (kind === 'restricted' || kind === 'expired') return base(false, 'metered_usage', 'not_entitled');
    if (!flag) return base(false, 'metered_usage', 'not_offered_before_flag');
    if (ctx.hosted_opt_in !== true) return base(false, 'metered_usage', 'separate_opt_in_required');
    if (ctx.phase === 'entitlement') {
      const { payer_id, member_id, book_id, policy_version, membership_version, plan_hash, consent_generation } = ctx.entitlement_scope || {};
      if (![payer_id, member_id, book_id, policy_version, plan_hash].every((v) => typeof v === 'string' && v.length > 0)
          || ![membership_version, consent_generation, ctx.authority_version].every((v) => Number.isSafeInteger(v) && v >= 0)) {
        return base(false, 'metered_usage', 'invalid_entitlement_scope');
      }
      const entitlement_ref = hashOf({ schema: 'hosted-entitlement/1', action, payer_id, member_id, book_id,
        policy_version, membership_version, plan_hash, consent_generation, authority_version: ctx.authority_version,
        kind, flag, hosted_opt_in: true });
      return base(true, 'metered_usage', 'entitled_to_reserve', { entitlement_ref });
    }
    if (ctx.reservation_ok !== true) return base(false, 'metered_usage', 'budget_reservation_required', { needs: '#858 reserve' });
    return base(true, 'metered_usage', 'metered_separately');
  }
  return base(false, 'none', 'unknown_action');
}

/** Compatibility matrix: every account kind × action, flag off and on. */
export function compatibilityMatrix(actions = [...NON_INFERENCE, 'legacy_explanation', 'hosted_specialist_run'], ctx = {}) {
  const rows = [];
  for (const action of actions) {
    for (const flag of [false, true]) {
      const cells = {};
      for (const k of ACCOUNT_KINDS) {
        const d = decide(k, action, { ...ctx, flag, flags: { pro_reports: flag }, hosted_opt_in: true, reservation_ok: true, existing_report: true });
        cells[k] = { allowed: d.allowed, consumes: d.consumes, reason: d.reason };
      }
      rows.push({ action, flag, cells });
    }
  }
  return rows;
}

/**
 * Capacity change on renewal, cancellation or downgrade. Linked and watched
 * are separate limits. Excess linked wallets need an explicit selection of
 * which stay active; the rest become inactive with history kept, and their
 * scheduled work pauses. Nothing is deleted.
 */
export function capacityLimits(accountKind) {
  const kind = kindFor(accountKind);
  if (!ACCOUNT_KINDS.includes(kind)) return null;
  const limits = TIERS[tierOf(kind)].limits;
  return { linked: kind === 'restricted' ? 0 : limits['wallets.linked'], watched: limits['watchlist.size'] };
}

export function capacityChange(state, toKind, { selection = null } = {}) {
  const limits = capacityLimits(toKind);
  return limits ? walletCapacity(state, limits, selection) : { ok: false, code: 'unknown_account' };
}

/** What a bill would contain, and what is still unresolved. No amounts are invented. */
export function invoiceBoundary(kind, { flag = false } = {}) {
  const t = TIERS[tierOf(kind)];
  return {
    subscription: { plan: t.label, list_price_usd_month: t.price_usd_month, source: 'worker/lib/tiers.js (unchanged)' },
    legacy_explanations: { included: t.limits['ai.explain.day'], billed: false },
    metered_ai: { billed: false, reason: flag ? 'checkout and settlement route unresolved (issues 223 and 860); provider payments disabled' : 'not offered before flag' },
    mcp_reads: { billed_by_defiscoring: false, host_fees: 'possible, set by the host' },
    checkout_dependency: 'unresolved',
  };
}
