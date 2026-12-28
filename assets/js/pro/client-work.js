// assets/js/pro/client-work.js
// ----------------------------------------------------------------------------
// The client-report workflow without the page (#779, #781, #782): what each
// role may do next, the review file, the changes between two revisions, the
// period comparison file and the text for every refusal.
//
// The server holds a report's digest, never its figures. A reviewer therefore
// opens the author's review file on their own device, and this module checks
// that the file is the exact revision under review before anyone can decide.
//
//   reviewActions(role, state, { is_author })   next steps, mirroring the Worker's TRANSITIONS
//   outcomeOf(disposition, revision)            what the reviewer states about a review, for the usage figures
//   revisionFromDraft(draft)                    a saved report as its frozen revision
//   reviewFile(revision) / openReviewFile(text, digest)
//   revisionChanges(previous, next)
//   comparisonJSON(cmp) / comparisonCSV(cmp)
//   createClient(fetch)                         requests; answers for a closed client book are dropped
//   dueReminder(reminder, now)                  this device's own reminder
// ----------------------------------------------------------------------------

import { canonicalJson, digestOf, sha256Hex } from "./canon.js";
import { buildRevision, verifyRevision, REVISION_SCHEMA } from "./revision.js";
import { csvCell } from "./export.js";
import { periodOf } from "./periods.js";

export const ROLE_LABELS = Object.freeze({ owner: "Owner", analyst: "Analyst", reviewer: "Reviewer", client_viewer: "Client viewer" });
export const ROLE_TEXT = Object.freeze({
  analyst: "Prepares reports and sends them for review.",
  reviewer: "Approves, returns or rejects reports written by someone else.",
  client_viewer: "Sees issued copies only, never notes or drafts.",
});
export const STATE_LABELS = Object.freeze({
  draft: "Draft", submitted: "Waiting for review", changes_requested: "Changes requested", rejected: "Rejected",
  approved: "Approved", withdrawn: "Withdrawn", invalidated: "Approval no longer applies",
});
export const COPY_LABELS = Object.freeze({ issued: "Current", superseded: "Replaced by another copy", withdrawn: "Withdrawn" });
export const EVENT_REASONS = Object.freeze({ revision_changed: "The report was edited", report_corrected: "The issued copy was corrected" });

// from > to: [label, needs a reason, needs the checked file, roles]. Kept equal to TRANSITIONS in worker/lib/pro/books.js by test/client-work.mjs.
export const STEPS = Object.freeze({
  "draft>submitted":             { label: "Send for review", roles: ["owner", "analyst"] },
  "changes_requested>submitted": { label: "Send for review again", roles: ["owner", "analyst"] },
  "submitted>approved":          { label: "Approve this revision", roles: ["reviewer"], file: true },
  "submitted>changes_requested": { label: "Request changes", roles: ["reviewer"], reason: true },
  "submitted>draft":             { label: "Return to author", roles: ["reviewer"] },
  "submitted>rejected":          { label: "Reject", roles: ["reviewer"], reason: true },
  "submitted>withdrawn":         { label: "Withdraw from review", roles: ["owner", "analyst"] },
  "approved>withdrawn":          { label: "Withdraw approval", roles: ["owner", "analyst", "reviewer"] },
  "changes_requested>draft":     { label: "Back to draft", roles: ["owner", "analyst"] },
});

export function reviewActions(role, state, { is_author = false } = {}) {
  return Object.entries(STEPS)
    .map(([key, step]) => ({ from: key.split(">")[0], to: key.split(">")[1], reason: false, file: false, ...step }))
    .filter((s) => s.from === state && s.roles.includes(role))
    // The author never decides on their own report.
    .filter((s) => !(is_author && s.to === "approved"));
}

/**
 * What a review led to, for the usage figures (#802). Asked only when the Worker says it
 * records them. Kept equal to DISPOSITIONS in review-telemetry-writer.js by test/client-work.mjs.
 */
export const OUTCOMES = Object.freeze({ no_change: "No change is needed", action_taken: "The client's position was changed", escalated: "Passed on to someone else", deferred: "Decided later" });

/** The stated outcome with two facts about the opened file: how many evidence records it lists, and that none is withheld. No figures. */
export const outcomeOf = (disposition, revision) => (Object.hasOwn(OUTCOMES, disposition) && revision ? { disposition, evidence_items: revision.evidence.length,
  evidence_permitted: revision.state !== "withheld" && revision.evidence.every((e) => e.status !== "retracted") } : null);

/* ---------------- saved report → revision → review file ---------------- */

/**
 * The frozen revision of a saved report, built the way the Reports page builds
 * it. The digest saved with the report decides: a report that no longer gives
 * the same digest is refused, so nobody reviews something other than what was previewed.
 */
export function revisionFromDraft(draft) {
  if (!draft?.input) return { ok: false, reason: "sample_report" };
  if (!draft.revision_digest) return { ok: false, reason: "not_previewed" };
  const { input } = draft;
  for (const mode of ["current", "historical"]) {
    let r;
    try {
      r = buildRevision({ ...JSON.parse(JSON.stringify(input)), sections: draft.layout?.sections || input.sections, scenarios: draft.scenarios?.length ? draft.scenarios : input.scenarios,
        mode, parent_revision: draft.parent_revision || input.parent_revision || null });
    } catch { return { ok: false, reason: "not_rebuilt" }; }
    if (r.ok && r.revision.digest === draft.revision_digest) return { ok: true, revision: r.revision };
  }
  return { ok: false, reason: "not_rebuilt" };
}

export const REVIEW_FILE_SCHEMA = "report-review-file/1";
/** What the approval covers besides the figures: the sections and disclosures' schema, by digest. */
export const manifestDigest = (revision) => digestOf({ schema: "review-manifest/1", revision_schema: revision.schema, revision_digest: revision.digest,
  audience: revision.audience, sections: revision.sections, template_id: revision.template_id, parent_revision: revision.parent_revision });

export const reviewFile = (revision) => JSON.stringify({ schema: REVIEW_FILE_SCHEMA, manifest_digest: manifestDigest(revision), revision }, null, 2) + "\n";
export const reviewFileName = (revision) => `defiscoring-review-${revision.cutoff.slice(0, 10)}-${revision.digest.slice(7, 19)}.json`;

/** Opens a file for one review. `expected` null accepts any intact revision (the earlier one, for the changes). */
export function openReviewFile(text, expected = null) {
  let doc;
  try { doc = JSON.parse(String(text).replace(/^\ufeff/, "")); } catch { return { ok: false, reason: "file_unreadable" }; }
  const revision = doc?.revision;
  if (doc?.schema !== REVIEW_FILE_SCHEMA || !revision || revision.schema !== REVISION_SCHEMA || !Array.isArray(revision.positions)) return { ok: false, reason: "file_not_a_review_file" };
  let intact;
  try { intact = verifyRevision(revision).ok && doc.manifest_digest === manifestDigest(revision); } catch { intact = false; }
  if (!intact) return { ok: false, reason: "file_altered" };
  if (expected && revision.digest !== expected) return { ok: false, reason: "file_other_revision" };
  return { ok: true, revision };
}

/* ---------------- what changed between two revisions ---------------- */

const short = (v) => (v == null ? "none" : typeof v === "object" ? canonicalJson(v) : String(v));
const POSITION_FIELDS = [["status", "status"], ["value", "value"], ["quantity", "quantity"], ["price", "price"], ["liquidation_threshold", "liquidation threshold"], ["reason", "reason"], ["asset", "asset"], ["kind", "kind"]];

/** Plain rows { area, item, from, to } for every difference a reviewer has to look at. */
export function revisionChanges(previous, next) {
  const out = [];
  const add = (area, item, from, to) => out.push({ area, item, from: short(from), to: short(to) });
  for (const [k, label] of [["cutoff", "cutoff"], ["currency", "currency"], ["mode", "mode"], ["audience", "audience"], ["state", "report state"]]) if (previous[k] !== next[k]) add("Report", label, previous[k], next[k]);
  const model = (r) => `${r.model.id} ${r.model.version}`;
  if (model(previous) !== model(next)) add("Method", "model", model(previous), model(next));
  if (canonicalJson(previous.methods) !== canonicalJson(next.methods)) add("Method", "methods", previous.methods.map((m) => `${m.id} ${m.version}`).join(", "), next.methods.map((m) => `${m.id} ${m.version}`).join(", "));
  if (previous.sections.join() !== next.sections.join()) add("Report", "sections", previous.sections.join(", "), next.sections.join(", "));
  const pairs = (area, a, b, compare) => {
    const A = new Map(a.map((x) => [x.id, x])), B = new Map(b.map((x) => [x.id, x]));
    for (const id of [...new Set([...A.keys(), ...B.keys()])].sort()) {
      if (!A.has(id)) add(area, id, "not in the earlier report", "added");
      else if (!B.has(id)) add(area, id, "in the earlier report", "removed");
      else compare(id, A.get(id), B.get(id));
    }
  };
  const whole = (area) => (id, a, b) => { if (canonicalJson(a) !== canonicalJson(b)) add(area, id, "earlier text", "changed"); };
  pairs("Holding", previous.positions, next.positions, (id, a, b) => { for (const [k, label] of POSITION_FIELDS) if ((a[k] ?? null) !== (b[k] ?? null)) add("Holding", `${id} ${label}`, a[k], b[k]); });
  pairs("Scenario", previous.scenarios, next.scenarios, (id, a, b) => { if (canonicalJson(a) !== canonicalJson(b)) add("Scenario", id, a.shock, b.shock); });
  pairs("Evidence", previous.evidence, next.evidence, (id, a, b) => { if (a.status !== b.status || a.digest !== b.digest) add("Evidence", id, a.status, b.digest === a.digest ? b.status : `${b.status}, new content`); });
  pairs("Note", previous.notes, next.notes, whole("Note"));
  pairs("Attached section", previous.attachments || [], next.attachments || [], whole("Attached section"));
  return out;
}

/* ---------------- period comparison file ---------------- */

const CAUSES = Object.freeze({ holdings: "Amount held changed", market: "Price changed", "holdings+market": "Amount held and price changed", revised_value: "Value was revised", holdings_added: "New holding",
  new_unsupported_holding: "New holding, not assessed", holdings_removed: "No longer held", coverage_changed: "Coverage changed", model_revision: "Model changed", membership_revision: "Wallets in the book changed" });
export const causeText = (c) => CAUSES[c] || c;
const TREND = Object.freeze({ cutoff_unreadable: "a cutoff cannot be read", same_cutoff: "both reports have the same cutoff", source_cutoff_mismatch: "a report's sources have another cutoff", observed_after_cutoff: "something was observed after a cutoff",
  stale_at_cutoff: "a report was read long before its cutoff", membership_changed: "the wallets in the book changed", different_denominators: "different holdings were assessed", model_changed: "the model changed", currency_changed: "the currency changed",
  incomplete_coverage: "at least one report is not complete", unresolved_differences: "some differences are unresolved", zero_base: "the earlier total is zero" });
export const trendReason = (r) => TREND[r] || r;

/** The comparison exactly as shown, dated and sealed. Exclusions of both periods are part of it. */
export function comparisonJSON(cmp, { made_at }) {
  const body = { ...cmp, made_at };
  return JSON.stringify({ ...body, integrity: { schema: "export-integrity/1", content_digest: digestOf(body) } }, null, 2) + "\n";
}
export function comparisonCSV(cmp, { made_at }) {
  const rows = [["record_type", "id", "from", "to", "delta", "detail"],
    ["meta", "made_at", null, null, null, made_at],
    ["period", "cutoff", cmp.pinned.from.cutoff, cmp.pinned.to.cutoff, null, null],
    ["period", "revision_digest", cmp.pinned.from.digest, cmp.pinned.to.digest, null, null],
    ["period", "currency", cmp.totals.from.currency, cmp.totals.to.currency, null, null],
    ["total", "assessed_value", cmp.totals.from.assessed_value, cmp.totals.to.assessed_value, null, `${cmp.totals.from.coverage}; ${cmp.totals.to.coverage}`]];
  if (cmp.totals.from.debt_value != null) rows.push(["total", "debt_value", cmp.totals.from.debt_value, cmp.totals.to.debt_value, null, null]);
  rows.push(["trend", cmp.trend.shown ? "percent" : "not_shown", null, null, cmp.trend.shown ? cmp.trend.pct : null, cmp.trend.shown ? null : cmp.trend.reasons.join("; ")]);
  for (const a of cmp.attribution) rows.push(["change", a.id, a.from ?? null, a.to ?? null, a.delta ?? null, a.reason ? `${a.cause}: ${a.reason}` : a.cause]);
  for (const u of cmp.unresolved) rows.push(["unresolved", u.id, null, null, null, u.reason]);
  for (const side of ["from", "to"]) for (const x of cmp.exclusions[side]) rows.push(["exclusion", x.position_id, side === "from" ? x.status : null, side === "to" ? x.status : null, null, x.reason]);
  const text = rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  return "\ufeff" + text + ["integrity", "end", null, null, null, `rows=${rows.length - 1};sha256=${sha256Hex(text)}`].map(csvCell).join(",") + "\r\n";
}

/* ---------------- reminders kept on this device ---------------- */

/** reminder: { cadence, tz, handled: [period keys], on } → the closed period to review now, or null. */
export function dueReminder(reminder, now) {
  if (!reminder?.on) return null;
  let p;
  try { p = periodOf(now, reminder.cadence, reminder.tz); } catch { return null; }
  // Only periods that closed after the reminder was set: an old period is not reported as missed.
  if (Date.parse(p.cutoff) <= Date.parse(reminder.since) || (reminder.handled || []).includes(p.key)) return null;
  return p;
}

/* ---------------- requests ---------------- */

const ERRORS = Object.freeze({
  feature_disabled: "This is not switched on yet. Personal reports work without it.",
  not_authenticated: "Sign in again to continue. Nothing was changed.",
  not_found: "This was not found, or you no longer have access to it.",
  mandate_expired: "Your access to this client has ended. Ask the owner to renew it.",
  role_not_permitted: "Your role on this client does not allow this.",
  grant_missing: "This needs a permission that has not been given.",
  quota_unknown: "No allowance is set for this yet, so it cannot start.",
  quota_exhausted: "The allowance for this period is used up.",
  plan_required: "This needs a Pro plan.",
  plan_expired: "Your plan has ended, so new work cannot start.", plan_unknown: "Your plan could not be confirmed, so new work is paused.",
  permission_unknown: "Your permission could not be checked, so this is paused. Try again later.",
  already_scheduled: "You already have this schedule. It is in the list, and nothing was added.",
  limit_reached: "You have reached the limit. Remove one first.",
  invalid_alias: "Enter a label of 1 to 80 characters.",
  member_not_found: "No account has this member ID. Ask the person to copy it from this page.",
  owner_role_fixed: "The owner's own access cannot be changed.",
  invalid_expiry: "Choose an end date in the future.", expiry_not_in_future: "Choose an end date in the future.", expiry_too_far: "Choose an end date within 90 days.",
  stale_version: "Someone else acted first. The review was loaded again.", transition_not_allowed: "This step is no longer possible. The review was loaded again.",
  different_revision: "The report under review has changed. The review was loaded again.",
  self_approval: "You wrote this report or sent it for approval, so someone else has to approve it.",
  reason_required: "Write a reason first.", invalid_reason: "Write a reason of up to 500 characters on one line.",
  replaced_report_not_found: "The report this one replaces is not in this client's list. Open the client again and choose it.",
  manifest_differs: "This revision is already open with other contents.",
  approval_required: "This report needs an approval before a copy can be issued.",
  issuance_unavailable: "Issuing copies is not available right now. Nothing was issued.",
  share_consent_absent: "The owner has not given, or has withdrawn, permission to share copies.", share_consent_required: "Give the sharing permission for this client first.",
  copy_not_current: "Only the current copy can be shared.",
  replacement_required: "Choose the copy that replaces this one.", replacement_not_current: "The replacement must be a current copy.",
  already_withdrawn: "This copy is already withdrawn.", already_replaced: "This copy already has a replacement.",
  consent_wording_changed: "The wording has changed. Read it again before you agree.",
  sync_consent_required: "Schedules on our servers need the saved-drafts permission first. A reminder on this device does not.",
  unknown_template: "Choose a template.", invalid_layout: "This layout cannot be used in a schedule. Choose another one.",
  already_prepared: "The draft for this period is already there, so it cannot be skipped.", invalid_tz: "This time zone is not recognised.", cancelled: "This schedule was cancelled.",
  sample_report: "This report uses sample data, so it cannot be sent for review.",
  not_previewed: "Open this report and preview it first.", not_rebuilt: "This saved report no longer gives the figures you previewed. Open it, preview it again and save it.",
  file_unreadable: "This file cannot be read. Ask the author for it again.",
  file_not_a_review_file: "This is not a review file. The author downloads it from this page.",
  file_altered: "This file was changed after the report was frozen. Do not rely on it.",
  file_other_revision: "This file is another report, not the one under review.",
  reports_unavailable: "Reports are not available right now. Nothing was changed. Try again.",
  offline: "The server could not be reached. Nothing was changed. Try again.",
});
export const errorText = (code) => ERRORS[code] || "This did not work. Nothing was changed. Try again.";

/**
 * Requests for the page. Each client book opened gets a new turn; an answer
 * that belongs to an earlier turn is reported as `stale` and never shown, so
 * one client's data cannot appear under another.
 */
export function createClient(fetchFn, base = "/api/v2/reports") {
  let turn = 0;
  return {
    /** Call when the open client changes. */
    next() { turn += 1; return turn; },
    async call(method, path, body, { shared = false } = {}) {
      const mine = turn;
      let status = 0, answer = null;
      try {
        const res = await fetchFn(base + path, { method, credentials: "include", cache: "no-store", headers: { accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
        status = res.status;
        answer = await res.json().catch(() => null);
      } catch { status = 0; }
      const stale = !shared && mine !== turn;
      if (status >= 200 && status < 300 && answer) return { ok: true, stale, status, body: answer };
      const error = status === 0 ? "offline" : status === 401 ? "not_authenticated" : answer?.error || "unknown";
      return { ok: false, stale, status, error, message: errorText(error) };
    },
  };
}
