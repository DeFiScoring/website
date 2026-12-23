// Subscription records use enterprise. Plan rights use organization for the
// same tier. Keep the conversion shared by the browser and Worker.
const KIND_BY_TIER = Object.freeze({ free: "free", pro: "pro", plus: "plus", enterprise: "organization" });
const TIER_BY_KIND = Object.fromEntries(Object.entries(KIND_BY_TIER).map(([tier, kind]) => [kind, tier]));

export function planKindForTier(tier) {
  return Object.hasOwn(KIND_BY_TIER, tier) ? KIND_BY_TIER[tier] : null;
}

export function subscriptionTierForKind(kind) {
  return Object.hasOwn(TIER_BY_KIND, kind) ? TIER_BY_KIND[kind] : null;
}
