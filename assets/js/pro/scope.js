// assets/js/pro/scope.js
// ----------------------------------------------------------------------------
// Preserve user scope through onboarding, privacy and team changes (#816).
// A saved return path is restored only after access is rechecked for the
// account that is signed in now. Switching workspace or account drops every
// piece of private state. The consent center keeps sync, client sharing and
// AI separate, each with its own receipt and withdrawal.
//
//   saveReturn(storage, { account_id, workspace_id, path, filters, focus, now })
//   resumeReturn(storage, { account_id, workspace_id, now, check(path) → { ok } }) → path | fallback
//   switchWorkspace(state, to)            → state with private context purged
//   inviteState(invite, { now, account, seats }) → valid | expired | used | wrong_account | revoked | waiting_for_seat
//   consentCenter(receipts)               → per-scope state, effect on requests, retention text
//   draftLocationLabel(draft)             local vs synced
//   currencyOnReturn(filters, rates, now) a restored non-USD view keeps its values only with a dated rate
//   dataRightsReceipt(kind, { status, body, holds, now }) → typed receipt for the existing
//                                         GET /api/account/export and POST /api/account/delete answers
//   teamRoster(members, { viewer, seats }) roles and seats; emails masked below owner/admin
//   notificationSettings(prefs, consent)   per-channel settings; AI digests follow the AI consent
//   enterpriseSignInReadiness(cfg)         readiness checklist only; never enabled from here
// ----------------------------------------------------------------------------

import { safeReturn } from "./shell.js";

const KEY = "defiscoring.pro.return.v1";
const RETURN_TTL_MS = 30 * 60e3;

export function saveReturn(storage, { account_id, workspace_id, path, filters = {}, focus = null, now }) {
  const rec = { account_id, workspace_id, path: safeReturn(path), filters, focus, at: now };
  try { storage.setItem(KEY, JSON.stringify(rec)); return true; } catch { return false; }
}

export async function resumeReturn(storage, { account_id, workspace_id, now, check, fallback = "/dashboard/" }) {
  let rec = null;
  try { rec = JSON.parse(storage.getItem(KEY) || "null"); } catch { rec = null; }
  try { storage.removeItem(KEY); } catch { /* ignore */ }
  if (!rec || typeof rec !== "object") return { path: fallback, restored: false, reason: "none" };
  if (!account_id) return { path: fallback, restored: false, reason: "not_signed_in" };
  if (rec.account_id !== account_id || rec.workspace_id !== workspace_id) return { path: fallback, restored: false, reason: "different_account_or_workspace" };
  const age = Date.parse(now) - Date.parse(rec.at); // NaN and a time after now are refused as well
  if (!(age >= 0 && age <= RETURN_TTL_MS)) return { path: fallback, restored: false, reason: "expired" };
  const path = safeReturn(rec.path, { fallback });  // the stored record can have been edited
  if (path !== rec.path) return { path: fallback, restored: false, reason: "unsafe_path" };
  let ok = null;
  try { ok = await check(path); } catch { return { path: fallback, restored: false, reason: "access_unconfirmed" }; }
  if (!ok?.ok) return { path: fallback, restored: false, reason: ok?.reason || "access_denied" };
  return { path, filters: rec.filters, focus: rec.focus, restored: true };
}

export const PRIVATE_STATE = Object.freeze(["drafts_cache", "preview", "recipients", "notes", "ai_state", "filters", "scope_cache", "staff_notes"]);
/** Display settings are the only state kept. Anything not listed here is private until someone decides otherwise. */
export const KEPT_STATE = Object.freeze(["theme", "locale", "density"]);
export function switchWorkspace(state, to) {
  return { ...Object.fromEntries(KEPT_STATE.filter((k) => Object.hasOwn(state, k)).map((k) => [k, state[k]])), workspace_id: to };
}

export function inviteState(invite, { now, account, seats }) {
  if (!invite) return { state: "invalid" };
  if (invite.revoked_at) return { state: "revoked" };
  if (invite.accepted_at) return { state: "used", message: "This invitation was already used. Sign in with the account that accepted it." };
  if (!(Date.parse(invite.expires_at) > Date.parse(now))) return { state: "expired", message: "This invitation has expired. Ask the workspace owner for a new one." };
  if (invite.for_account && invite.for_account !== account) return { state: "wrong_account" };
  if (seats && !["ok", "not_applicable"].includes(seats.state)) return { state: "waiting_for_seat", message: "The invitation is valid, but no seat is free. Ask the workspace owner to free one, then open it again." };
  return { state: "valid", role: invite.role, scope: invite.scope };
}

/** Viewer roles never receive staff notes, whatever the route. Nor does a member who was removed. */
export function notesFor(role, notes, { removed_at } = {}) {
  return !removed_at && ["owner", "analyst", "reviewer"].includes(role) ? notes : [];
}

export const RETENTION = Object.freeze({
  sync: "Synced drafts are deleted from our storage within 30 days after you withdraw. Copies on your devices stay until you remove them.",
  client_share: "Recipients lose access immediately. Files they already downloaded cannot be recalled.",
  ai: "No further book data is sent to the assistant. Earlier assistant responses stay in your drafts until you delete them.",
  archive: "Archived issued copies stay until their retention period ends; withdrawn copies stop being served immediately.",
});

export function consentCenter(receipts) {
  return ["sync", "client_share", "ai", "archive"].map((scope) => {
    const active = receipts.find((r) => r.scope === scope && !r.revoked_at);
    const last = receipts.filter((r) => r.scope === scope).sort((a, b) => (a.granted_at < b.granted_at ? 1 : -1))[0];
    return {
      scope, granted: !!active, receipt: last ? { id: last.receipt_id, granted_at: last.granted_at, revoked_at: last.revoked_at || null } : null,
      effect: active ? "allowed" : "subsequent requests are refused",
      retention: RETENTION[scope],
    };
  });
}

/** Withdraw one permission: every open grant of that scope ends. Returns new receipts and leaves the input alone. */
export function withdrawConsent(receipts, scope, now) {
  return receipts.map((r) => (r.scope === scope && !r.revoked_at ? { ...r, revoked_at: now } : r));
}

export function draftLocationLabel(draft) {
  return draft.storage === "synced" ? "Synced to your account" : "Only on this device";
}

/* ---------------- S04 gap-fill for #816 ---------------- */

/**
 * A return path may carry a display currency. Values in a non-USD currency are
 * shown only with a rate dated on or before `now` and no older than `max_age_h`.
 * Otherwise the currency is kept (no silent switch to USD) and the values are
 * withheld with a reason.
 */
export function currencyOnReturn(filters = {}, rates = {}, now, { max_age_h = 24 } = {}) {
  const currency = typeof filters.currency === "string" ? filters.currency.toUpperCase() : "USD";
  if (currency === "USD") return { currency, fx: "not_needed" };
  const r = rates[currency];
  const at = Date.parse(r?.as_of), n = Date.parse(now);
  if (!r || !(Number(r.rate) > 0 && Number.isFinite(Number(r.rate))) || !Number.isFinite(at) || !Number.isFinite(n)) return { currency, fx: "withheld", reason: "no_dated_rate", message: `No dated ${currency} rate is available, so values are withheld. They are not shown in USD under a ${currency} label.` };
  if (at > n) return { currency, fx: "withheld", reason: "rate_after_now", message: `The ${currency} rate is dated after this view, so values are withheld.` };
  if (n - at > max_age_h * 3600e3) return { currency, fx: "withheld", reason: "rate_stale", as_of: r.as_of, message: `The latest ${currency} rate is from ${r.as_of}, older than ${max_age_h} hours, so values are withheld.` };
  return { currency, fx: "dated", rate: String(r.rate), as_of: r.as_of };
}

/**
 * Receipts for the existing data-rights endpoints. `body` is the JSON the
 * Worker returned; nothing here calls it. `holds` are records kept under a
 * retention rule (issued copies, audit entries), each { category, until, reason }.
 * Every receipt says what was done, what was kept and why, and where to
 * challenge it. A file already downloaded is never described as deleted.
 */
export const DATA_RIGHTS_CHALLENGE = Object.freeze({ href: "/dashboard/report-issue/", label: "Question this outcome" });
const KEPT_ALWAYS = "Files you already downloaded stay on your devices; we cannot reach or delete them.";
export function dataRightsReceipt(kind, { status, body, holds = [], now } = {}) {
  const id = (p) => `${p}_${String(now || "").replace(/[^0-9]/g, "").slice(0, 14) || "unknown"}`;
  if (status === 401) return { kind, state: "sign_in_required", message: "Sign in again to continue. Nothing was changed." };
  if (kind === "export") {
    if (status === 200 && body && typeof body === "object") return { kind, state: "ready", receipt_id: id("ex"), at: now, message: "Your data export is ready to download." };
    return { kind, state: "unavailable", message: "The export could not be prepared. Nothing was changed; try again later.", challenge: DATA_RIGHTS_CHALLENGE };
  }
  if (kind === "correction") {
    return { kind, state: "routed", message: "Corrections to a report figure go through a challenge on that report version, so reviewers can check the evidence.", next: { href: "/dashboard/report-issue/", label: "Challenge a figure" } };
  }
  if (kind !== "deletion") return { kind, state: "unknown", message: "Unknown request type." };
  // The endpoint answers 200 (finished) or 207 (some records failed). Any other answer means it did not run.
  if (![200, 207].includes(status) || !body || typeof body !== "object" || typeof body.success !== "boolean") return { kind, state: "unavailable", message: "Deletion could not start. Nothing was deleted; your account is unchanged.", challenge: DATA_RIGHTS_CHALLENGE };
  const deleted = body.deleted && typeof body.deleted === "object" ? body.deleted : {};
  const failed = Object.keys(body.errors || {});
  const kept = [
    ...holds.map((h) => ({ category: h.category, until: h.until || null, reason: h.reason || "retention rule" })),
    ...(Array.isArray(body.notes) && body.notes.length ? [{ category: "aggregates", until: null, reason: body.notes.join(" ") }] : []),
  ];
  const base = { kind, receipt_id: id("del"), at: now, deleted, kept, kept_on_devices: KEPT_ALWAYS, challenge: DATA_RIGHTS_CHALLENGE };
  if (status === 207 || body.success === false || failed.length) {
    return { ...base, state: "partial", failed,
      message: `Deletion did not finish: ${failed.join(", ") || "some records"} could not be removed. Your sign-in was kept so you can retry; nothing else is undone.` };
  }
  if (holds.length) {
    return { ...base, state: "restricted",
      message: `Your account data was deleted. ${holds.length} record type${holds.length === 1 ? " is" : "s are"} kept under a retention rule until the date shown, then removed.` };
  }
  return { ...base, state: "complete", message: "Your account data was deleted." };
}

/** Team roles and seats. Emails are visible to the owner and admins only; others see masked addresses. */
export function teamRoster(members = [], { viewer, seats } = {}) {
  const me = members.find((m) => m.id === viewer);
  const canSee = me && !me.removed_at && !(me.invited && !me.joined_at) && ["owner", "admin"].includes(me.role);
  const mask = (e) => { const [u, d] = String(e || "").split("@"); return d ? `${u.slice(0, 1)}•••@${d}` : "hidden"; };
  return {
    can_manage: !!canSee,
    rows: members.map((m) => ({ id: m.id, role: m.role, state: m.removed_at ? "removed" : m.invited && !m.joined_at ? "invited" : "active",
      email: canSee || m.id === viewer ? m.email : mask(m.email) })),
    seats: seats ?? null,
  };
}

/** Notification channels. An AI-written digest is offered only while the AI consent is on. */
export function notificationSettings(prefs = {}, consent = []) {
  const aiOn = consent.find((c) => c.scope === "ai")?.granted === true;
  return [
    { id: "alerts_email", label: "Alert emails", on: prefs.alerts_email !== false, available: true },
    { id: "report_ready", label: "Report ready", on: prefs.report_ready !== false, available: true },
    { id: "review_updates", label: "Review and challenge updates", on: prefs.review_updates !== false, available: true },
    { id: "ai_digest", label: "Assistant-written weekly digest", on: aiOn && prefs.ai_digest === true, available: aiOn,
      reason: aiOn ? null : "Off because the assistant permission is withdrawn." },
  ];
}

/**
 * Enterprise sign-in readiness. A checklist only: this repository runs no
 * identity provider, so the state is never "enabled". Email sign-in for an
 * owner is required as the recovery path.
 */
export function enterpriseSignInReadiness(cfg = {}) {
  const items = [
    { id: "domain_verified", label: "Company email domain verified", done: cfg.domain_verified === true },
    { id: "roles_mapped", label: "Directory groups mapped to roles", done: cfg.roles_mapped === true },
    { id: "recovery_owner", label: "At least one owner can sign in by email code (recovery)", done: (cfg.recovery_owners || 0) >= 1 },
  ];
  const ready = items.every((i) => i.done);
  return { state: ready ? "ready_for_review" : "not_ready", enabled: false, items,
    message: ready ? "Ready for review. Turning on company sign-in is a separate, reviewed step and is not available here yet." : "Not ready. Complete the items below; email sign-in keeps working meanwhile." };
}
