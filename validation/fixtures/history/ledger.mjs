// Synthetic version manifests and change explanations for the #252 change log,
// permalinks and tombstones. Invented values; no real model, subject or source.
export const MANIFESTS = Object.freeze({
  "1": { dimensions: { required: ["liquidity", "oracle", "governance"], optional: [] }, liquidity: { ladder: [1000, 10000, 100000] }, sources: ["fixture_src_a", "fixture_src_b"] },
  "2": { dimensions: { required: ["liquidity", "oracle", "governance"], optional: [] }, liquidity: { ladder: [1000, 10000, 100000, 1000000] }, sources: ["fixture_src_a", "fixture_src_b"] },
  "3": { dimensions: { required: ["liquidity", "oracle", "governance"], optional: ["dependencies"] }, liquidity: { ladder: [1000, 10000, 100000] }, sources: ["fixture_src_a", "fixture_src_c"] },
});

export const WHY = Object.freeze({
  "1→2": "Liquidity: added a larger ladder step so exit cost is shown for bigger positions.",
  "2→1": "Rollback to version 1 after a data defect in the new liquidity step; liquidity ladder restored.",
  "1→3": "Dimensions: dependencies added as optional. Sources: fixture_src_b replaced by fixture_src_c after a licence review.",
});

export const PUBLISHED_AT = "2026-03-02T00:00:00.000Z";
