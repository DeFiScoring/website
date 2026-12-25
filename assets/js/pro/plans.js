// assets/js/pro/plans.js
// ----------------------------------------------------------------------------
// Plan comparison and entitlement-aware account states (#817). The comparison
// is generated from the capability contract (capabilities.js), so the table,
// the Reports button and the server's permission check cannot disagree.
// Proposed offers are labelled as proposals; no price is changed and no
// checkout is started here. Billing states are synthetic records only.
//
//   comparisonRows(plans)            rows of { action, label, cells: { plan: included|separate|no } }
//   reportButton(ctx)                → { enabled, label, reason }
//   billingState(record)             trial | active | past_due | suspended | downgraded | unknown, with what still works,
//                                    plus seats, renewal, restoration and assistant (AI) usage, each kept apart
//   seatState(seats)                 ok | full | over | unknown (seats never gate personal reports)
//   aiUsage(ai)                      not_offered | available | exhausted | unknown; cost stays unknown unless priced
//   planChange(from, to)             what a plan change ends, starts and keeps
//   requestOnce(store, key, fn)      duplicate requests run once
//
// Reports are deterministic: building, previewing and exporting one never
// calls a model, so no report action reads or spends assistant usage.
// ----------------------------------------------------------------------------

import { PLAN_CATALOG, PERSONAL_ACTIONS, RESTRICTED_ACTIONS, can, DENIAL_REASONS } from "./capabilities.js";

export const ACTION_LABELS = Object.freeze({
  create: "Create reports", edit: "Edit drafts", local_save: "Save drafts on this device", reopen: "Reopen saved drafts",
  render_preview: "Preview", export_pdf: "Personal PDF export", export_csv: "Personal CSV export", export_json: "Personal JSON export",
  sync: "Sync drafts across devices", client_review: "Client books and independent review", sign: "Signed issued copies",
  archive: "Archive issued copies", share: "Share with recipients",
  public_read: "Public research and methodology", rwa_local_export: "Local RWA toolkit export",
});

export function comparisonRows(plans = ["free", "pro", "plus", "enterprise"]) {
  // The comparison is only published with pro_reports on (pricing/index.html), so it describes that offer.
  const acct = (plan) => ({ account: { id: "cmp", plan, plan_status: "active" }, flags: { pro_reports: true } });
  const rows = [];
  for (const action of ["public_read", "rwa_local_export", ...PERSONAL_ACTIONS, ...RESTRICTED_ACTIONS]) {
    const cells = {};
    for (const p of plans) {
      if (RESTRICTED_ACTIONS.includes(action)) cells[p] = "separate"; // own grant; never bundled by purchase
      else cells[p] = can(acct(p), action).ok ? "included" : "no";
    }
    rows.push({ action, label: ACTION_LABELS[action], cells });
  }
  return { plans: plans.map((p) => ({ id: p, label: PLAN_CATALOG[p].label })), rows,
    note: "“Separate permission” features need their own agreement and are not enabled by buying a plan. No prices are shown or changed here." };
}

export function reportButton(ctx) {
  const r = can(ctx, "create");
  return r.ok ? { enabled: true, label: "New report" } : { enabled: false, label: "New report", reason: r.reason, message: DENIAL_REASONS[r.reason] };
}

/**
 * record = { plan, status, trial_ends_at?, invoice_status?, allowance?: { remaining },
 *            renews_at?, cancel_at_period_end?, period_end?, restored_at?,
 *            seats?: { total, used }, ai?: { included, used, unit_cost_nano? } }
 * Synthetic records only; nothing here reads or changes a billing system.
 */
export function billingState(record, { now } = {}) {
  if (!record || typeof record !== "object" || !Object.hasOwn(PLAN_CATALOG, record.plan ?? "")) {
    return { plan: record?.plan ?? null, local_exports_available: true, state: "unknown", invoice: "unknown",
      seats: seatState(null), renewal: { kind: "unknown" }, ai: aiUsage(undefined),
      message: "We could not confirm your plan. New report operations are paused; local files you already made are unaffected." };
  }
  const invoice = ["paid", "open", "void", "uncollectible"].includes(record.invoice_status) ? record.invoice_status : "unknown";
  const base = { plan: record.plan, local_exports_available: true, invoice,
    seats: seatState(record.seats), renewal: renewalOf(record, now), ai: aiUsage(record.ai) };
  if (record.status === "trialing") {
    const days = daysUntil(record.trial_ends_at, now);
    return { ...base, state: "trial", ends_at: record.trial_ends_at ?? null, days_left: days,
      message: days == null ? "Trial end date unknown." : isPast(record.trial_ends_at, now) ? "The trial end date has passed. Access can stop at any time; drafts on this device stay." : days <= 3 ? `Trial access ends in ${days} day${days === 1 ? "" : "s"}. Drafts on this device stay.` : undefined };
  }
  if (record.status === "suspended") return { ...base, state: "suspended", message: "Your account is suspended. Previewed local work stays available." };
  if (record.status === "canceled" || record.status === "expired") return { ...base, state: "downgraded", message: "Pro has ended. Report creation is paused; drafts and files already on this device are kept." };
  if (record.status === "past_due") return { ...base, state: "past_due", message: "Payment is overdue. Access continues while billing retries." };
  // Same reading as planStateOf(): a missing status is active, any other unrecognised one is unknown.
  if (record.status != null && record.status !== "active") return { ...base, state: "unknown", message: "We could not confirm your plan. New report operations are paused; local files you already made are unaffected." };
  const restored = record.restored_at ? { restored: true, restored_at: record.restored_at,
    message: "Your plan is active again. Report creation is back; drafts kept on this device were not changed." } : {};
  const allowance = record.allowance ? (!Number.isFinite(record.allowance.remaining) ? "unknown" : record.allowance.remaining <= 0 ? "exhausted" : "available") : "not_metered";
  return { ...base, state: "active", allowance, ...restored };
}

/** Seats decide who can be invited. A member's own personal reports never depend on a seat (capabilities.js). */
export function seatState(seats) {
  if (seats == null) return { state: "not_applicable" };
  const { total, used } = seats;
  if (!Number.isInteger(total) || !Number.isInteger(used) || total < 0 || used < 0) return { state: "unknown", message: "Seat count unavailable; invitations are paused until it is confirmed." };
  const available = total - used;
  if (available < 0) return { state: "over", total, used, available: 0, message: `${used} members on ${total} seats. Nobody is removed automatically; new invitations are paused.` };
  if (available === 0) return { state: "full", total, used, available, message: "All seats are in use. New invitations wait for a free seat." };
  return { state: "ok", total, used, available };
}

/**
 * Assistant (AI) usage is shown on its own line so it is never confused with the
 * report entitlement. `included` null = not offered on this plan. A cost is
 * shown only when a unit price is on the record; otherwise it is "unknown".
 */
export function aiUsage(ai) {
  const note = "Reports are built without AI. Creating, previewing and exporting a report uses none of this.";
  if (ai === null || (ai && ai.included === null)) return { state: "not_offered", note };
  if (!ai || !Number.isInteger(ai.used) || !Number.isInteger(ai.included) || ai.used < 0 || ai.included < 0) return { state: "unknown", cost: "unknown", note, message: "Assistant usage could not be read. Assistant requests are paused; reports are unaffected." };
  const remaining = Math.max(0, ai.included - ai.used);
  const extra = Math.max(0, ai.used - ai.included);
  const cost = extra === 0 ? "none" : Number.isSafeInteger(ai.unit_cost_nano) && ai.unit_cost_nano >= 0 ? { nano_usd: extra * ai.unit_cost_nano } : "unknown";
  return { state: remaining === 0 ? "exhausted" : "available", used: ai.used, included: ai.included, remaining, extra, cost, note };
}

function renewalOf(r, now) {
  if (r.status === "canceled" || r.status === "expired") return { kind: "ended" };
  if (r.cancel_at_period_end) return r.period_end ? { kind: "ends", at: r.period_end, days_left: daysUntil(r.period_end, now) } : { kind: "unknown" };
  if (r.renews_at && isPast(r.renews_at, now)) return { kind: "overdue", at: r.renews_at };
  if (r.renews_at) return { kind: "renews", at: r.renews_at };
  return { kind: r.plan === "free" ? "none" : "unknown" };
}

const isPast = (at, now) => Date.parse(at) < Date.parse(now);
function daysUntil(at, now) {
  const a = Date.parse(at), n = Date.parse(now);
  if (!Number.isFinite(a) || !Number.isFinite(n)) return null;
  return Math.max(0, Math.ceil((a - n) / 86_400_000));
}

export function requestOnce(store, key, fn) {
  if (store.has(key)) return { duplicate: true, result: store.get(key) };
  const result = fn();
  store.set(key, result);
  // A failed request must not be handed back as the answer to the next try.
  if (typeof result?.then === "function") result.then(undefined, () => { if (store.get(key) === result) store.delete(key); });
  return { duplicate: false, result };
}

/** What a move from one plan to another ends and keeps. Separate permissions are not part of a plan, so they are not listed. */
export function planChange(from, to) {
  const { rows } = comparisonRows([from, to]);
  const pick = (a, b) => rows.filter((r) => r.cells[from] === a && r.cells[to] === b).map((r) => r.label);
  return { ends: pick("included", "no"), starts: pick("no", "included"), keeps: from === to ? [] : ["Drafts and files already on this device"] };
}
