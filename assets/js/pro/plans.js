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
//   billingState(record)             trial | active | past_due | suspended | downgraded | unknown, with what still works
//   requestOnce(store, key, fn)      duplicate requests run once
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
  const acct = (plan) => ({ account: { id: "cmp", plan, plan_status: "active" } });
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

/** record = { plan, status, trial_ends_at?, invoice_status?, allowance?: { remaining } } — synthetic only. */
export function billingState(record, { now }) {
  const base = { plan: record.plan, local_exports_available: true };
  if (!record || !PLAN_CATALOG[record.plan]) return { ...base, state: "unknown", message: "We could not confirm your plan. New report operations are paused; local files you already made are unaffected." };
  const invoice = ["paid", "open", "void", "uncollectible"].includes(record.invoice_status) ? record.invoice_status : "unknown";
  if (record.status === "trialing") return { ...base, state: "trial", ends_at: record.trial_ends_at, invoice };
  if (record.status === "suspended") return { ...base, state: "suspended", invoice, message: "Your account is suspended. Previewed local work stays available." };
  if (record.status === "canceled" || record.status === "expired") return { ...base, state: "downgraded", invoice };
  if (record.status === "past_due") return { ...base, state: "past_due", invoice, message: "Payment is overdue. Access continues while billing retries." };
  if (record.allowance && record.allowance.remaining === 0) return { ...base, state: "active", invoice, allowance: "exhausted" };
  return { ...base, state: "active", invoice, allowance: record.allowance ? (record.allowance.remaining == null ? "unknown" : "available") : "not_metered" };
}

export function requestOnce(store, key, fn) {
  if (store.has(key)) return { duplicate: true, result: store.get(key) };
  const result = fn();
  store.set(key, result);
  return { duplicate: false, result };
}
