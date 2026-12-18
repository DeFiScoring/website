// assets/js/pro/asset-sections.js
// ----------------------------------------------------------------------------
// Multi-asset research comparisons and class-specific report sections (#814).
// Each class has its own template, evidence fields and reasons to abstain.
// Subjects are ranked together only when they share a class and a method
// version; otherwise the comparison lists them unranked with the reason. No
// aggregate across classes is produced unless a template approves it (none do).
//
//   CLASS_TEMPLATES
//   classSection(subject, { cutoff, rights })   → fields traced to dated evidence, withheld fields with reasons
//   comparePeers(subjects, { cutoff })          → { ranked[], unranked[] }
// ----------------------------------------------------------------------------

export const CLASS_TEMPLATES = Object.freeze({
  native:     { label: "Native and governance assets", fields: ["supply", "issuance_schedule", "holder_concentration", "governance_power"], model: "class-native" },
  stablecoin: { label: "Stablecoin redeemability", fields: ["reserve", "redemption_terms", "peg_deviation", "attestation"], model: "class-stablecoin" },
  collateral: { label: "Collateral and oracles", fields: ["oracle_source", "oracle_freshness", "liquidity_depth", "haircut"], model: "class-derivative" },
  rwa:        { label: "RWA claims", fields: ["issuer", "legal_review", "issuer_claim", "redemption_window", "holder_eligibility"], model: "class-rwa" },
  nft:        { label: "NFT collections and items", fields: ["floor", "sales_volume", "unique_buyers", "trait_rarity"], model: "class-nft" },
});

/** Reasons a field is withheld. */
export const WITHHOLD = Object.freeze({
  missing: "No dated evidence for this field at the cutoff.",
  disputed: "The evidence is disputed; no value is shown until the dispute is resolved.",
  stale: "The evidence is older than this field's freshness limit.",
  locked: "Redemption is currently locked; no redeemable value is implied.",
  thin_market: "Too few independent sales to support a price.",
  rights: "Your plan or the source licence does not permit this field.",
  expired: "The evidence has expired.",
});

/**
 * subject = { id, class, method_version, listed_from?, delisted_at?, evidence: { [field]: { value, at, evidence_id, state?: ok|disputed|stale|locked|thin_market|expired, kind?: measured|issuer_claim|legal_review } } }
 */
export function classSection(subject, { cutoff, rights = null } = {}) {
  const t = CLASS_TEMPLATES[subject.class];
  if (!t) return { ok: false, reason: "class_not_supported" };
  const fields = t.fields.map((f) => {
    const e = subject.evidence?.[f];
    if (rights && !rights.includes(f)) return { field: f, status: "withheld", reason: "rights", text: WITHHOLD.rights };
    if (!e || e.at > cutoff) return { field: f, status: "withheld", reason: "missing", text: WITHHOLD.missing };
    if (e.expires_at && e.expires_at <= cutoff) return { field: f, status: "withheld", reason: "expired", text: WITHHOLD.expired, evidence_id: e.evidence_id };
    if (e.state && e.state !== "ok") return { field: f, status: "withheld", reason: e.state, text: WITHHOLD[e.state] || e.state, evidence_id: e.evidence_id, at: e.at };
    return { field: f, status: "shown", value: e.value, at: e.at, evidence_id: e.evidence_id, kind: e.kind || "measured" };
  });
  return {
    ok: true, section: `class_${subject.class}`, label: t.label, subject: subject.id, model: `${t.model}@${subject.method_version}`, cutoff,
    fields,
    // Legal review, issuer claims and measurements stay in separate groups.
    groups: {
      measured: fields.filter((f) => f.status === "shown" && f.kind === "measured").map((f) => f.field),
      issuer_claim: fields.filter((f) => f.status === "shown" && f.kind === "issuer_claim").map((f) => f.field),
      legal_review: fields.filter((f) => f.status === "shown" && f.kind === "legal_review").map((f) => f.field),
    },
  };
}

/** Rank only comparable subjects listed at the cutoff; everything else unranked with a reason. */
export function comparePeers(subjects, { cutoff, score = (s) => s.score }) {
  const listed = subjects.filter((s) => (!s.listed_from || s.listed_from <= cutoff));
  const notYet = subjects.filter((s) => s.listed_from && s.listed_from > cutoff).map((s) => ({ id: s.id, reason: "not_listed_at_cutoff" }));
  const groups = new Map();
  for (const s of listed) {
    const k = `${s.class}|${s.method_version}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const [mainKey] = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)[0] || [];
  const ranked = (groups.get(mainKey) || []).filter((s) => score(s) != null)
    .sort((a, b) => score(b) - score(a) || (a.id < b.id ? -1 : 1))
    .map((s, i) => ({ id: s.id, rank: i + 1, score: score(s), delisted: s.delisted_at && s.delisted_at <= cutoff ? s.delisted_at : null }));
  const unranked = [
    ...listed.filter((s) => `${s.class}|${s.method_version}` !== mainKey).map((s) => ({ id: s.id, reason: "incompatible_method", detail: `${s.class}@${s.method_version}` })),
    ...(groups.get(mainKey) || []).filter((s) => score(s) == null).map((s) => ({ id: s.id, reason: "no_score" })),
    ...notYet,
  ];
  return { cutoff, method: mainKey || null, ranked, unranked, aggregate: null };
}
