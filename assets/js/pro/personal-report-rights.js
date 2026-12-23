// The one place that decides whether a plan includes personal reports (#1019).
// Capabilities (browser and Worker), plan rights and the pricing table all use
// it. Callers apply account, book, source and prior-local-authority checks.
//
// One switch, `pro_reports`, releases the entitlement:
//   off  what the published table says: PDF export on Plus and Enterprise only
//   on   Pro, Plus and Enterprise create, save and export PDF, CSV and JSON
// It is off unless it is exactly `true`. The pricing page reads it from
// _config.yml and the Worker from PRO_REPORT_FLAGS; test/report-entitlement.mjs
// fails if the two committed values differ.
export const PERSONAL_REPORTS_FLAG = "pro_reports";
export const personalReportsReleased = (flags) => flags?.[PERSONAL_REPORTS_FLAG] === true;

export function personalReportOffer(kind, { flags, pdf }) {
  if (personalReportsReleased(flags)) return ["pro", "plus", "organization"].includes(kind)
    ? { allowed: true, reason: "plan_includes_personal_reports" }
    : { allowed: false, reason: "upgrade_required" };
  if (!pdf) return { allowed: false, reason: "not_offered_before_flag" };
  return kind === "plus" || kind === "organization" ? { allowed: true, reason: "legacy_plus_pdf" }
    : { allowed: false, reason: "upgrade_required" };
}
