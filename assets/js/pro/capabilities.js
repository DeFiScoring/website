// assets/js/pro/capabilities.js
// ----------------------------------------------------------------------------
// Pro report capabilities (#774). One table answers "may this account do X to
// this book for this purpose?" for the UI (assets/js/pro/reports-app.js), the
// plan comparison (assets/js/pro/plans.js, #817) and the Worker
// (worker/handlers/reports-v2.js). The Worker resolves independently from its
// own records; the UI only renders what the Worker would answer.
//
// Product decisions (#715): Pro includes building, saving and exporting a
// report for the member's own permitted scope. A second seat, an advisor
// contract and an AI grant are never evaluated for those actions. The plan right
// is released by one switch, flags.pro_reports (#1019); while it is off, only the
// published PDF row applies. Client
// review, signing, archive and sharing are separate permissions, each behind
// its own grant and a disabled-by-default flag. Purchase never implies them.
//
//   resolveCapabilities(ctx)            → { plan_state, allowed[], denied{action: reason}, preserved[] }
//   can(ctx, action)                    → { ok, reason? }
//   PERSONAL_ACTIONS, RESTRICTED_ACTIONS, DENIAL_REASONS, PLAN_CATALOG
// ----------------------------------------------------------------------------

import { planKindForTier } from "./plan-kinds.js";
import { personalReportOffer, personalReportsReleased } from "./personal-report-rights.js";

export const CAPABILITIES_VERSION = "pro-capabilities/1";

/** Owner-only actions on the member's own book. Unmetered, no seat, no AI. */
export const PERSONAL_ACTIONS = Object.freeze([
  "create", "edit", "local_save", "reopen", "render_preview", "export_pdf", "export_csv", "export_json",
]);
/** Actions with their own grant; never inferred from a plan purchase. */
export const RESTRICTED_ACTIONS = Object.freeze([
  "sync", "client_review", "sign", "archive", "share",
]);
/** Existing public surfaces keep their current rules (anonymous included). */
export const PUBLIC_ACTIONS = Object.freeze(["public_read", "rwa_local_export"]);
export const ALL_ACTIONS = Object.freeze([...PUBLIC_ACTIONS, ...PERSONAL_ACTIONS, ...RESTRICTED_ACTIONS]);

/** Per-action grant name and flag that must both be present. */
const RESTRICTED_RULES = Object.freeze({
  sync:          { grant: "sync",          flag: "report_sync",      metered: "sync.objects" },
  client_review: { grant: "client_mandate", flag: "client_books",    metered: null },
  sign:          { grant: "issuance",       flag: "report_issuance", metered: "issued.reports" },
  archive:       { grant: "archive_consent", flag: "report_issuance", metered: "archive.bytes" },
  share:         { grant: "recipient_share", flag: "report_sharing", metered: null },
});

export const DENIAL_REASONS = Object.freeze({
  not_authenticated: "Sign in to use reports.",
  plan_required: "Report creation and export are included in Pro.",
  plan_required_pdf: "PDF report export is included in Plus and Enterprise.",
  plan_expired: "Your plan has lapsed. Local work you already previewed stays available.",
  plan_unknown: "Your plan could not be confirmed, so new report operations are paused.",
  membership_revoked: "Your membership for this book was removed.",
  not_book_owner: "Only the owner of this book can do this.",
  purpose_not_permitted: "This book's purpose does not allow reports.",
  source_restricted: "A source in this book does not permit this use.",
  grant_missing: "This needs a separate permission that this account has not granted.",
  permission_unknown: "This permission could not be checked, so the action is paused. Try again later.",
  feature_disabled: "This feature is not enabled.",
  quota_unknown: "The usage counter is unavailable, so metered operations are paused.",
  quota_exhausted: "The allowance for this period is used up.",
});

/**
 * Plans the resolver knows. `personal_reports` is the only plan-derived
 * permission; restricted actions read grants, never the plan. Allowances are
 * configuration (unapproved values stay null = "not offered").
 */
export const PLAN_CATALOG = Object.freeze({
  free:       { label: "Free",       personal_reports: false, allowances: {} },
  pro:        { label: "Pro",        personal_reports: true,  allowances: { "sync.objects": null, "issued.reports": null, "archive.bytes": null } },
  plus:       { label: "Plus",       personal_reports: true,  allowances: { "sync.objects": null, "issued.reports": null, "archive.bytes": null } },
  enterprise: { label: "Enterprise", personal_reports: true,  allowances: { "sync.objects": null, "issued.reports": null, "archive.bytes": null } },
});

export const DEFAULT_FLAGS = Object.freeze({
  pro_reports: false, // personal reports as a plan right (#1019); see personal-report-rights.js
  report_sync: false, client_books: false, report_issuance: false, report_sharing: false, consent_center: false,
});

/**
 * ctx = {
 *   account: { id, plan, plan_status: active|trialing|past_due|expired|canceled|null, contracted? } | null,
 *   book:    { id, owner_id, kind: personal|client, purpose, membership?: { role, revoked } } | null,
 *   sources: [{ id, permits: [actions...] }]   // source policy for the book's evidence
 *   grants:  { sync?: true, issuance?: true, ..., unreadable?: [grant names whose record could not be read] }
 *   flags:   { report_sync?: bool, ... }      // defaults all false
 *   quota:   { "sync.objects": { remaining: number } | { unavailable: true } }
 *   authorized_local: [revision_digest...]    // revisions already previewed while entitled
 *   revision_digest?: string                  // the revision this request concerns
 * }
 */
export function resolveCapabilities(ctx = {}) {
  const allowed = [];
  const denied = {};
  const preserved = [];
  const flags = { ...DEFAULT_FLAGS, ...(ctx.flags || {}) };
  const planState = planStateOf(ctx.account);

  for (const a of PUBLIC_ACTIONS) allowed.push(a); // current public access rules unchanged

  for (const action of [...PERSONAL_ACTIONS, ...RESTRICTED_ACTIONS]) {
    const r = decide(action, ctx, planState, flags);
    if (r.ok) { allowed.push(action); if (r.preserved) preserved.push(action); }
    else denied[action] = r.reason;
  }
  return { version: CAPABILITIES_VERSION, plan_state: planState, allowed, denied, preserved };
}

export function can(ctx, action) {
  if (!ALL_ACTIONS.includes(action)) return { ok: false, reason: "feature_disabled" };
  const caps = resolveCapabilities(ctx);
  return caps.allowed.includes(action)
    ? { ok: true, preserved: caps.preserved.includes(action) }
    : { ok: false, reason: caps.denied[action] };
}

export function planStateOf(account) {
  if (!account || !account.id) return "anonymous";
  if (!planKindForTier(account.plan)) return "unknown";
  const st = account.plan_status ?? "active";
  if (st === "active" || st === "trialing") return "active";
  if (st === "past_due") return "active"; // grace: billing retries do not revoke access
  if (st === "expired" || st === "canceled" || st === "suspended") return "lapsed";
  return "unknown";
}

/** The evidence use each action needs from every source in the book (#744). */
export const SOURCE_USE = Object.freeze({
  create: "personal", edit: "personal", local_save: "personal", reopen: "personal",
  render_preview: "personal", export_pdf: "personal", export_csv: "personal", export_json: "personal",
  sync: "personal", client_review: "client", sign: "issue", archive: "issue", share: "share",
});

const LOCAL_FOLLOW_UPS =new Set(["reopen", "export_pdf", "export_csv", "export_json"]);

function decide(action, ctx, planState, flags) {
  if (planState === "anonymous") return { ok: false, reason: "not_authenticated" };
  const book = ctx.book || null;
  const acct = ctx.account;

  // Book checks first: they hold whatever the plan.
  if (book) {
    if (book.membership?.revoked) return { ok: false, reason: "membership_revoked" };
    const isOwner = book.owner_id === acct.id;
    if (book.kind !== "client" && !isOwner) return { ok: false, reason: "not_book_owner" };
    if (book.purpose && !["personal_review", "client_review", "research"].includes(book.purpose)) {
      return { ok: false, reason: "purpose_not_permitted" };
    }
  }

  // A source that does not list the action blocks it (evidence rights, #744).
  const use = SOURCE_USE[action];
  for (const s of ctx.sources || []) {
    if (!Array.isArray(s.permits) || !s.permits.includes(use)) return { ok: false, reason: "source_restricted" };
  }

  if (PERSONAL_ACTIONS.includes(action)) {
    if (book && book.kind === "client") return { ok: false, reason: "not_book_owner" };
    // Work already authorized locally stays usable when its plan right ends:
    // a lapse, a downgrade, an unreadable plan, or pro_reports turned back off.
    const authorized = ctx.revision_digest && (ctx.authorized_local || []).includes(ctx.revision_digest);
    const preserved = LOCAL_FOLLOW_UPS.has(action) && authorized;
    if (planState === "active") {
      const offer = personalReportOffer(planKindForTier(acct.plan), { flags, pdf: action === "export_pdf" });
      if (offer.allowed) return { ok: true };
      if (preserved) return { ok: true, preserved: true };
      if (personalReportsReleased(flags)) return { ok: false, reason: "plan_required" };
      return { ok: false, reason: action === "export_pdf" ? "plan_required_pdf" : "feature_disabled" };
    }
    if (preserved) return { ok: true, preserved: true };
    return { ok: false, reason: planState === "lapsed" ? "plan_expired" : "plan_unknown" };
  }

  // Restricted: own grant + own flag, on a paid plan in good standing. A plan never grants one, and a downgrade to Free ends it.
  const rule = RESTRICTED_RULES[action];
  if (!flags[rule.flag]) return { ok: false, reason: "feature_disabled" };
  if (planState !== "active") return { ok: false, reason: planState === "lapsed" ? "plan_expired" : "plan_unknown" };
  if (!PLAN_CATALOG[acct.plan]?.personal_reports) return { ok: false, reason: "plan_required" };
  if (!ctx.grants?.[rule.grant]) return { ok: false, reason: ctx.grants?.unreadable?.includes(rule.grant) ? "permission_unknown" : "grant_missing" };
  if (rule.metered) {
    const q = ctx.quota?.[rule.metered];
    if (!q || q.unavailable || typeof q.remaining !== "number") return { ok: false, reason: "quota_unknown" };
    if (q.remaining <= 0) return { ok: false, reason: "quota_exhausted" };
  }
  return { ok: true };
}

/** Context fields the resolver reads. A seat count or AI balance is never one. */
export const EVALUATED_FIELDS = Object.freeze([
  "account.id", "account.plan", "account.plan_status", "book", "sources", "grants", "flags", "quota",
  "authorized_local", "revision_digest",
]);
