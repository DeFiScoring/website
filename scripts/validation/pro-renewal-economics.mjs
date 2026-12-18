// scripts/validation/pro-renewal-economics.mjs
// ----------------------------------------------------------------------------
// Self-serve Pro subscription renewal economics (S35, extends #831).
//
// #831's pilot calculator (pilot-economics.mjs, S14) prices analyst-assisted
// reviews. This one prices the self-serve Pro subscription: one member, one
// month, personal reports rendered locally, optional issued copies (#780),
// optional accepted AI commentary (#856, pass-through). It answers:
//   - what one more subscriber-month costs on each report path,
//   - which price would break even (no price is chosen here),
//   - what renewal was actually observed, with unknowns kept apart.
//
// Rules (match #831 and the price-free policy of #817):
//   - Money is integer nano-units (1 unit = 1,000,000,000 nanos), so a per-request
//     meter stays an integer. No floats in sums.
//   - A missing *material* cost blocks every contribution and margin figure (null).
//   - No price is assumed. With price null, contribution is null and only the
//     break-even price is reported.
//   - Zero paid subscriber-months → undefined unit cost (null), never 0.
//   - Renewal counts only dated, paid renewals. Pending, unknown and refunded
//     are reported separately and never imputed. Bounds show their effect.
//   - Thresholds in RENEWAL_GATE are proposals for the owner, not decisions.
// Pure functions over synthetic records. Nothing is billed, priced or sent.
// ----------------------------------------------------------------------------
import { RECURRING } from "./pilot-economics.mjs";

export const RENEWAL_VERSION = "0.1.0";
export const NANOS = 1_000_000_000;

/** Each meter belongs to exactly one #831 recurring category. */
export const METERS = Object.freeze({
  platform_base:      { category: "compute",  unit: "month",               driver: "fixed" },
  capability_request: { category: "compute",  unit: "request",             driver: "per_report_session" },
  draft_sync_write:   { category: "storage",  unit: "write",               driver: "per_synced_draft" },
  issue_render_job:   { category: "render",   unit: "job",                 driver: "per_issued_copy" },
  issue_signing:      { category: "render",   unit: "signature",           driver: "per_issued_copy" },
  issued_copy_storage:{ category: "storage",  unit: "copy-month",          driver: "per_issued_copy_month" },
  recipient_delivery: { category: "delivery", unit: "recipient-open",      driver: "per_recipient_open" },
  price_source:       { category: "source",   unit: "subscriber-month",    driver: "per_subscriber_month" },
  support_contact:    { category: "support",  unit: "contact",             driver: "per_support_contact" },
  analyst_minute:     { category: "analyst",  unit: "minute",              driver: "per_analyst_minute" },
});
/** Revenue deductions, not costs: card processing. Unknown until billing is chosen. */
export const DEDUCTIONS = Object.freeze(["payment_percent_bp", "payment_fixed"]);

/**
 * Which meters are material for this usage. A meter is material when its
 * driver is non-zero; the base, source and support meters are always material.
 */
export function materialMeters(usage) {
  const m = new Set(["platform_base", "capability_request", "price_source", "support_contact"]);
  if (usage.synced_drafts > 0) m.add("draft_sync_write");
  if (usage.issued_copies > 0) { m.add("issue_render_job"); m.add("issue_signing"); m.add("issued_copy_storage"); }
  if (usage.recipient_opens > 0) m.add("recipient_delivery");
  if (usage.analyst_minutes > 0) m.add("analyst_minute");
  return [...m];
}

const DRIVER = {
  fixed: () => 1,
  per_report_session: (u) => u.report_sessions * (u.requests_per_session ?? 2),
  per_synced_draft: (u) => u.synced_drafts,
  per_issued_copy: (u) => u.issued_copies,
  per_issued_copy_month: (u) => u.issued_copy_months,
  per_recipient_open: (u) => u.recipient_opens,
  per_subscriber_month: (u) => u.paid_subscriber_months,
  per_support_contact: (u) => u.support_contacts,
  per_analyst_minute: (u) => u.analyst_minutes,
};

const int = (x) => { if (!Number.isSafeInteger(x)) throw new TypeError(`expected integer nanos, got ${x}`); return x; };
const divRound = (a, b) => (b === 0 ? null : Math.round(a / b));

/**
 * Cost of one month of usage under one scenario.
 * usage: { paid_subscriber_months, report_sessions, local_reports, synced_drafts, issued_copies,
 *          issued_copy_months, recipient_opens, support_contacts, analyst_minutes, ai_accepted_nanos }
 * rates: { [meter]: nanos per unit | null }, deductions: { payment_percent_bp, payment_fixed } (null = unknown)
 */
export function monthCost(usage, rates) {
  const material = materialMeters(usage);
  const missing = material.filter((k) => rates[k] === null || rates[k] === undefined);
  const lines = {};
  for (const [k, def] of Object.entries(METERS)) {
    const qty = DRIVER[def.driver](usage);
    lines[k] = rates[k] == null ? (material.includes(k) ? null : 0) : int(rates[k]) * qty;
  }
  const byCategory = Object.fromEntries(RECURRING.map((c) => [c, 0]));
  for (const [k, v] of Object.entries(lines)) if (v != null) byCategory[METERS[k].category] += v;
  const known_total = Object.values(lines).reduce((s, v) => s + (v ?? 0), 0);
  return { lines, by_category: byCategory, known_total, missing_material: missing, total: missing.length ? null : known_total };
}

/**
 * Unit economics per scenario. price_nanos may be null (no price chosen).
 * AI commentary is pass-through (#856): it is reported, never netted into
 * the report path, and does not change a report's cost.
 */
export function unitEconomics({ usage, scenarios, price_nanos = null, deductions = {} }) {
  const out = {};
  const n = usage.paid_subscriber_months;
  for (const [name, rates] of Object.entries(scenarios)) {
    const c = monthCost(usage, rates);
    const fixed = c.lines.platform_base;
    const variable = c.total == null ? null : c.total - (fixed ?? 0);
    const dedKnown = DEDUCTIONS.every((d) => deductions[d] != null);
    const perSub = n > 0 && variable != null ? divRound(variable, n) : null;
    const perSubAll = n > 0 && c.total != null ? divRound(c.total, n) : null;
    // Break-even: price p with p - p*bp/10000 - fixed_fee = cost  →  p = (cost + fixed_fee) * 10000 / (10000 - bp)
    const be = (cost) => (cost == null || !dedKnown ? null : Math.ceil((cost + deductions.payment_fixed) * 10000 / (10000 - deductions.payment_percent_bp)));
    const netPrice = price_nanos == null || !dedKnown ? null : price_nanos - Math.round(price_nanos * deductions.payment_percent_bp / 10000) - deductions.payment_fixed;
    const reportsLocal = usage.local_reports, reportsIssued = usage.issued_copies;
    out[name] = {
      ...c,
      cost_per_paid_subscriber_month: perSubAll,
      variable_cost_per_paid_subscriber_month: perSub,
      // Local reports render in the browser: their only server cost is the capability
      // check. Upper bound: every capability request is charged to local reports.
      cost_per_local_report: reportsLocal > 0 && c.lines.capability_request != null ? divRound(c.lines.capability_request, reportsLocal) : null,
      cost_per_issued_copy: reportsIssued > 0 && [c.lines.issue_render_job, c.lines.issue_signing].every((v) => v != null) ? divRound(c.lines.issue_render_job + c.lines.issue_signing, reportsIssued) : null,
      break_even_price_variable: be(perSub),
      break_even_price_with_fixed: be(perSubAll),
      contribution_per_paid_subscriber_month: netPrice == null || perSub == null ? null : netPrice - perSub,
      margin_claim_allowed: c.missing_material.length === 0 && n > 0 && price_nanos != null && dedKnown,
      blocked_by: [...c.missing_material, ...(dedKnown ? [] : ["payment_deductions"]), ...(price_nanos == null ? ["price_not_set"] : []), ...(n > 0 ? [] : ["no_paid_subscriber_months"])],
      ai_pass_through_nanos: usage.ai_accepted_nanos ?? 0,
    };
  }
  return out;
}

/* ------------------------------ renewal ------------------------------ */

export const PERIOD_STATUS = Object.freeze(["paid", "pending", "cancelled", "refunded", "unknown"]);

/**
 * Observed renewals between consecutive periods. A renewal counts only when the
 * next period is "paid" with a dated record. Each subscriber contributes one
 * transition per consecutive pair where the earlier period was paid.
 */
export function renewalTransitions(subscribers) {
  const counts = { renewed_paid: 0, pending: 0, cancelled: 0, refunded: 0, unknown: 0 };
  const undated = [];
  for (const s of subscribers) {
    const ps = [...s.periods].sort((a, b) => (a.period < b.period ? -1 : 1));
    for (let i = 0; i + 1 < ps.length; i++) {
      if (ps[i].status !== "paid") continue;
      const next = ps[i + 1];
      if (!PERIOD_STATUS.includes(next.status)) { counts.unknown++; continue; }
      if (next.status === "paid" && !next.paid_at) { counts.unknown++; undated.push(`${s.id}:${next.period}`); continue; }
      counts[next.status === "paid" ? "renewed_paid" : next.status]++;
    }
    // A paid final period with nothing after it is not a transition: it is not yet due.
  }
  const resolved = counts.renewed_paid + counts.cancelled + counts.refunded;
  const all = resolved + counts.pending + counts.unknown;
  return {
    counts, resolved, transitions: all, undated_paid: undated,
    renewal_rate: resolved ? counts.renewed_paid / resolved : null,
    // Bounds: every pending/unknown fails (lower) or renews (upper).
    renewal_rate_bounds: all ? [counts.renewed_paid / all, (counts.renewed_paid + counts.pending + counts.unknown) / all] : null,
    unresolved_share: all ? (counts.pending + counts.unknown) / all : null,
  };
}

/** Proposed gate thresholds (owner decision; not adopted). */
export const RENEWAL_GATE = Object.freeze({ min_resolved_transitions: 30, max_unresolved_share: 0.1, min_consecutive_periods: 2, proposed: true });

export function renewalGate(subscribers, gate = RENEWAL_GATE) {
  const t = renewalTransitions(subscribers);
  const periods = new Set(subscribers.flatMap((s) => s.periods.map((p) => p.period)));
  const reasons = [];
  if (t.resolved < gate.min_resolved_transitions) reasons.push("insufficient_resolved_transitions");
  if (t.unresolved_share == null || t.unresolved_share > gate.max_unresolved_share) reasons.push("too_many_unresolved");
  if (periods.size < gate.min_consecutive_periods + 1) reasons.push("too_few_periods");
  return { ...t, result: reasons.length ? "insufficient_evidence" : "measured", reasons, gate,
    // Expected paid months only when the rate is measured and below 1.
    expected_paid_months: !reasons.length && t.renewal_rate < 1 ? 1 / (1 - t.renewal_rate) : null };
}

/** Per-scenario lifetime contribution = contribution × expected paid months − nothing else; null when either is unknown. */
export function lifetimeContribution(unit, gate) {
  return Object.fromEntries(Object.entries(unit).map(([k, u]) => [k,
    u.contribution_per_paid_subscriber_month == null || gate.expected_paid_months == null ? null : Math.round(u.contribution_per_paid_subscriber_month * gate.expected_paid_months)]));
}

/** Format nanos as a unit string with 4 decimals, for records only. */
export const fmt = (m) => (m == null ? "unknown" : (m / NANOS).toFixed(4));
