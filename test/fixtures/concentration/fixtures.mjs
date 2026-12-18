/* Synthetic fixtures for the shared concentration library (#513). No real network,
 * operator, address or stake is described here; every value is invented and hand-computed.
 */
export const NET = "synthetic:net-a";
export const T0 = "2026-01-01T00:00:00.000Z";
export const T_END = "2026-06-01T00:00:00.000Z"; // an attribution ends here
export const BEFORE = "2026-03-01T00:00:00.000Z";
export const AFTER = "2026-07-01T00:00:00.000Z";

export const addr = (c) => "0x" + c.repeat(40);
const A1 = addr("a"), A2 = addr("1"), A3 = addr("2"), B = addr("b"), C = addr("c"), D = addr("d");

let seq = 0;
export const att = (participant, entity_id, extra = {}) => ({
  attribution_id: `att_${String(++seq).padStart(3, "0")}`, participant, network: NET, entity_id, level: "entity",
  method: "steward_reviewed", confidence: "high", source: "synthetic_steward_review", valid_from: T0, valid_to: null, status: "current", ...extra,
});

// ── three keys mapping to one entity ────────────────────────────────────────
// Address level: weights 10,10,10,20,15,15 (total 80).
// Entity level: A1..A3 → ent_a (30), B → ent_b (20), C → ent_c (15), D → ent_d (15).
export const THREE_KEYS = [
  { participant: A1.toUpperCase().replace("0X", "0x"), weight: 10 }, { participant: A2, weight: 10 }, { participant: A3, weight: 10 },
  { participant: B, weight: 20 }, { participant: C, weight: 15 }, { participant: D, weight: 15 },
];
export const THREE_KEYS_ATTRIBUTIONS = [
  att(A1, "ent_a"), att(A2, "ent_a"), att(A3, "ent_a"), att(B, "ent_b"), att(C, "ent_c"), att(D, "ent_d"),
];
// Hand-computed (all exact binary fractions except entropy and effective number).
export const THREE_KEYS_EXPECT = {
  address: { top1: 20 / 80, hhi: 3 * (10 / 80) ** 2 + (20 / 80) ** 2 + 2 * (15 / 80) ** 2, threshold_half: 3, units: 6 }, // hhi = 0.1796875
  entity: { top1: 30 / 80, hhi: (30 / 80) ** 2 + (20 / 80) ** 2 + 2 * (15 / 80) ** 2, threshold_half: 2, units: 4, gini: 0.15625 }, // hhi = 0.2734375
};

// ── a large unattributed share (bounds reported) ───────────────────────────
// Weights: B 40 attributed; four unattributed keys of 15 each (60%).
export const LARGE_UNATTRIBUTED = [
  { participant: B, weight: 40 }, { participant: addr("3"), weight: 15 }, { participant: addr("4"), weight: 15 }, { participant: addr("5"), weight: 15 }, { participant: addr("6"), weight: 15 },
];
export const LARGE_UNATTRIBUTED_ATTRIBUTIONS = [att(B, "ent_b")];
export const LARGE_UNATTRIBUTED_EXPECT = {
  unattributed_share: 0.6,
  independent: { top1: 0.4, hhi: 0.4 ** 2 + 4 * 0.15 ** 2 }, // 0.25
  one_entity: { top1: 0.6, hhi: 0.4 ** 2 + 0.6 ** 2 }, // 0.52
};

// ── two sources attributing one key to different entities ─────────────────
export const CONFLICT_HOLDINGS = [{ participant: A1, weight: 50 }, { participant: B, weight: 50 }];
export const CONFLICT_ATTRIBUTIONS = [
  att(A1, "ent_a", { source: "synthetic_source_x", method: "source_declared" }),
  att(A1, "ent_z", { source: "synthetic_source_y", method: "source_declared" }),
  att(B, "ent_b"),
];

// ── an attribution that ends at T_END (as-of before and after) ─────────────
export const EXPIRING_HOLDINGS = [{ participant: A1, weight: 30 }, { participant: A2, weight: 30 }, { participant: B, weight: 40 }];
export const EXPIRING_ATTRIBUTIONS = [att(A1, "ent_a", { valid_to: T_END }), att(A2, "ent_a", { valid_to: T_END }), att(B, "ent_b")];

// ── low-confidence and inferred-only attributions ──────────────────────────
export const LOW_CONF_HOLDINGS = EXPIRING_HOLDINGS;
export const LOW_CONF_ATTRIBUTIONS = [att(A1, "ent_a", { confidence: "low" }), att(A2, "ent_a", { confidence: "low" }), att(B, "ent_b")];
export const INFERRED_ATTRIBUTIONS = [
  att(A1, "ent_a", { method: "inferred", confidence: "medium", source: "synthetic_heuristic" }),
  att(A2, "ent_a", { method: "inferred", confidence: "medium", source: "synthetic_heuristic" }),
  att(B, "ent_b"),
];

// ── a single-entity set ────────────────────────────────────────────────────
export const SINGLE_HOLDINGS = [{ participant: A1, weight: 7 }, { participant: A2, weight: 3 }];
export const SINGLE_ATTRIBUTIONS = [att(A1, "ent_a"), att(A2, "ent_a")];

// ── existing helpers' own fixtures, restated for the equivalence checks ────
// class-nft holderConcentration (test/class-nft.mjs §4): the eoa rows after exclusion.
export const NFT_HELPER_CASE = [{ holder: "e", count: 900, kind: "escrow" }, { holder: "s", count: 50, kind: "staking" }, { holder: "b", count: 10, kind: "bridge" }, { holder: "x", count: 30, kind: "eoa" }, { holder: "y", count: 10, kind: "eoa" }];
// class-native topShare (test/class-native.mjs).
export const NATIVE_HELPER_CASE = { shares: [0.1, 0.3, 0.2, 0.05], n: 2 };

/** Deterministic permutation (reverse and rotate) used by the order-independence check. */
export const permute = (xs, k = 2) => { const r = xs.slice().reverse(); return [...r.slice(k), ...r.slice(0, k)]; };
