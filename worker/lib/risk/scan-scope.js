// worker/lib/risk/scan-scope.js
// ----------------------------------------------------------------------------
// Risk R1 (#760): what a wallet scan covered, and whether it may enter the
// complete history. Contract: docs/data-contracts/risk-wallet-completeness.md.
//
// Only a complete scan, meaning the default chain set or wider with no failed
// input, is written to health_scores. That table feeds the public badge, the
// score history and the rescore scheduler's watermark (MAX(computed_at)). A
// filtered (?chains=) or interrupted scan is still answered, with its own
// scope and time, but changes none of those three.
// ----------------------------------------------------------------------------

export const SCAN_SCOPE_VERSION = "scan-scope/1";

/**
 * filter: the ?chains= value or null; chains: the chain ids actually scanned;
 * defaultChains: the default scan set; failed: whether any input failed.
 * positions (optional): countPositions() over the slots the scan tried to
 * read. An unread slot is incomplete coverage, so the scan is excluded from
 * the complete history (#760). `unassessed` is not a reason: it also counts
 * active positions that were read.
 * `complete` is true exactly when no reason excludes the scan.
 */
export function scanScope({ filter = null, chains = [], defaultChains = [], failed = false, scored = true, positions = null, at = Date.now() } = {}) {
  const set = new Set(chains);
  const coversDefault = defaultChains.every((c) => set.has(c));
  const reasons = [];
  if (filter) reasons.push("chain_filter");
  if (!coversDefault) reasons.push("default_chains_not_covered");
  if (failed) reasons.push("input_failed");
  if (!scored) reasons.push("not_scored");
  if (positions && (positions.complete === false || (positions.unknown ?? 0) > 0)) reasons.push("positions_unread");
  return {
    version: SCAN_SCOPE_VERSION,
    complete: reasons.length === 0,
    chains: [...chains].sort(),
    filter: filter || null,
    scanned_at: new Date(at).toISOString(),
    excluded_from_history: reasons,
  };
}
