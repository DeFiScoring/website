// Active-plan offers shared by capabilities and Worker plan rights. Callers
// apply account, source and prior-local-authority checks separately.
export function personalReportOffer(kind, { enabled, pdf }) {
  if (enabled === true) return ["pro", "plus", "organization"].includes(kind)
    ? { allowed: true, reason: "plan_includes_personal_reports" }
    : { allowed: false, reason: "upgrade_required" };
  if (!pdf) return { allowed: false, reason: "not_offered_before_flag" };
  return kind === "plus" || kind === "organization" ? { allowed: true, reason: "legacy_plus_pdf" }
    : { allowed: false, reason: "upgrade_required" };
}
