// worker/lib/risk/claim-dossier.js
// ----------------------------------------------------------------------------
// Risk R5 (#764): a typed claim dossier for one holder's rights in a
// stablecoin or RWA share class. It joins an existing issuer review to holder
// category, register, custodian, segregation, encumbrances, transfer
// restrictions, valuation vintage, gates, fees, payment destination and
// remedies. It returns four separate decisions: backing, eligible redemption,
// settlement evidence and recovery range. It reads fixtures only.
// Contract: docs/data-contracts/risk-claim-dossier.md.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const CLAIM_DOSSIER_VERSION = "claim-dossier/1";

export const SUSPEND = Object.freeze({
  STALE_NAV: "stale_nav", FREEZE: "freeze_applies", PERMISSION_EXPIRED: "permission_expired",
  REGISTER_CONFLICT: "register_conflict", AGREEMENT_UNAVAILABLE: "private_agreement_unavailable",
});

const t = (s) => Date.parse(s);

/**
 * Holder category at a cutoff, from an append-only category history:
 * [{ category, effective_at, recorded_at }]. A record is used only if it was
 * both effective and recorded by the cutoff. Later records never rewrite the
 * answer at an earlier cutoff.
 */
export function holderCategoryAt(history = [], cutoff) {
  const c = t(cutoff);
  const usable = history.filter((h) => t(h.effective_at) <= c && t(h.recorded_at) <= c)
    .sort((a, b) => t(a.effective_at) - t(b.effective_at) || t(a.recorded_at) - t(b.recorded_at));
  return usable.length ? usable[usable.length - 1].category : null;
}

/**
 * dossier: {
 *   instrument: { id, kind: "stablecoin"|"rwa_share", eligible_categories:[...] , route_limit? },
 *   holder: { id, category_history:[...], verified: bool },
 *   balance: "decimal",
 *   register: { status: "consistent"|"conflict"|"unavailable", reviewer, vintage },
 *   attestation: { assets_at, reviewer, vintage, liabilities?: bool, priority?: bool, segregation?: bool, net_backing? , recovery_pct? },
 *   nav: { as_of, max_age_hours },
 *   freeze: { applies: bool, reason? }, permission: { expires_at }, agreement: { available: bool },
 *   custodian, encumbrances, transfer_restrictions, gates, fees, payment_destination, remedies,
 *   data_rights: { redistribution: "permitted"|"not_permitted"|"unknown" }
 * }
 */
export function evaluateDossier(d, { cutoff }) {
  const reviewer = d.attestation?.reviewer ?? null, vintage = d.attestation?.vintage ?? null;
  const category = holderCategoryAt(d.holder?.category_history ?? [], cutoff);

  // Suspension reasons apply to the affected claim and propagate to the report.
  const suspended = [];
  if (d.nav && (t(cutoff) - t(d.nav.as_of)) / 3.6e6 > (d.nav.max_age_hours ?? 24)) suspended.push(SUSPEND.STALE_NAV);
  if (d.freeze?.applies) suspended.push(SUSPEND.FREEZE);
  if (d.permission?.expires_at && t(d.permission.expires_at) <= t(cutoff)) suspended.push(SUSPEND.PERMISSION_EXPIRED);
  if (d.register?.status === "conflict") suspended.push(SUSPEND.REGISTER_CONFLICT);
  if (d.agreement && d.agreement.available === false) suspended.push(SUSPEND.AGREEMENT_UNAVAILABLE);

  // 1. Backing observation: only what the attestation shows. Asset evidence alone
  //    never populates seniority, segregation, net backing or recovery.
  const unknowns = [];
  const a = d.attestation || {};
  const field = (name, present, value) => {
    if (present) return { state: "evidenced", value, reviewer, vintage };
    unknowns.push(name);
    return { state: "unknown", value: null, reviewer, vintage };
  };
  const hasLiab = !!a.liabilities, hasPrio = !!a.priority;
  const backing = {
    assets_observed: a.assets_at ? { state: "evidenced", as_of: a.assets_at, reviewer, vintage } : { state: "unknown" },
    seniority: field("seniority", hasPrio, a.seniority ?? null),
    segregation: field("segregation", !!a.segregation && hasLiab, a.segregation ?? null),
    net_backing: field("net_backing", hasLiab && a.net_backing != null, a.net_backing ?? null),
  };

  // 2. Eligible redemption: only an eligible, verified holder may enter a direct
  //    redemption scenario; route limits still apply. Secondary sale is separate.
  let redemption;
  const eligibleCats = d.instrument?.eligible_categories ?? [];
  if (!d.holder?.verified || category == null) redemption = { state: "unverified", reason: "holder_category_unverified" };
  else if (!eligibleCats.includes(category)) redemption = { state: "ineligible", reason: "holder_category_not_eligible", category };
  else redemption = { state: "eligible", category, route_limit: d.instrument.route_limit ?? null,
    amount: d.instrument.route_limit != null && Q.of(d.instrument.route_limit).cmp(d.balance) < 0 ? d.instrument.route_limit : d.balance };
  if (suspended.length && redemption.state === "eligible") redemption = { ...redemption, state: "suspended", reasons: suspended };
  const secondary_sale = { state: "separate", note: "Secondary-market sale is evaluated by liquidity models, not by redemption rights." };

  // 3. Settlement evidence: a payment destination and remedies must be on file.
  const settlement = d.payment_destination && d.remedies
    ? { state: suspended.length ? "suspended" : "documented", payment_destination: d.payment_destination, remedies: d.remedies, reasons: suspended }
    : { state: "unknown", missing: [!d.payment_destination && "payment_destination", !d.remedies && "remedies"].filter(Boolean) };

  // 4. Recovery range: requires liability and priority evidence; otherwise withheld.
  let recovery;
  if (!hasLiab || !hasPrio) recovery = { state: "withheld", reason: "no_liability_or_priority_evidence", reviewer, vintage };
  else if (suspended.length) recovery = { state: "suspended", reasons: suspended };
  else recovery = { state: "supported", low_pct: a.recovery_low_pct ?? null, high_pct: a.recovery_high_pct ?? null, reviewer, vintage };

  return {
    version: CLAIM_DOSSIER_VERSION, instrument: d.instrument?.id, holder: d.holder?.id, cutoff, holder_category: category,
    decisions: { backing, redemption, secondary_sale, settlement, recovery },
    unknowns, suspended,
    // Rights in an asset and rights to redistribute its supporting data are different things.
    data_rights: { redistribution: d.data_rights?.redistribution ?? "unknown", scope: "supporting_data_only" },
    report: { suspended_reasons: suspended, unknowns, reviewer, document_vintage: vintage },
  };
}
