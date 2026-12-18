# Assurance studies: rating stability, as-known replay, rank stability (X4 #824, X6 #826, X8 #828)

## `scripts/validation/rating-stability.mjs` (#824)
- `registerStudy` freezes per-family tolerances, materiality, the baseline model, thresholds (`hard_contractual` or `inferred_band`) and registered discontinuities with their rationale. It also requires the `data_cutoff` (no later than `registered_at`) and, per threshold, a positive epsilon, a registered family and a sensitivity range `{ low, high, step }` containing the threshold (at most 200 points). `thresholdSweep` reports the cutoff and the score range and review actions across that range.
- `thresholdSweep` probes below, at and above each threshold and reports changes in score, rank, review action and abstention. An unregistered jump above tolerance is flagged.
- `invariance` checks repeated equivalents, reordering, relabelling and unit conversion. `missingEvidence` requires availability to change explicitly.
- `known621` runs the nine #621 class-robustness cases individually. `correctionComparison` compares frozen held-out cases before and after a correction; the accept, revise or withhold decision is left to an independent reviewer.

## `scripts/validation/as-known-replay.mjs` (#826)
- Synthetic analogues only; no licensed material has been admitted. Records carry an attribution (chain fact, common dependency, economic claim, off-chain statement) and a stage (disclosure, effect, detection, intervention, correction, recovery).
- `asKnownPacket` uses records known by the decision time; unavailable records give unresolved intervals. `restatedPacket` applies later corrections. `overlapOnce` counts each dependency once per position.
- `policyResponse` gives watch, review or restrict; an off-chain statement alone never restricts. `compare` reports reversals, and a quiet control is included.
- `manifest`, `verifyManifest` and `recreate` form a paired evidence and policy manifest: any changed input or policy fails, and an inadmissible source is blocked from inference.

## `scripts/validation/rank-stability.mjs` (#828)
- `membershipAt` returns member, retired, migrated or not yet listed. `rankAt` gives an informational capitalisation ranking with competition ties. Unknown supply is unrankable. The `published_at` cutoff keeps the as-published view (#587). Migrated and retired members stay in `history` and are not double counted.
- `stability` reports reversals, top-k turnover and unrankable share. `sensitivityMatrix` varies supply choice and cutoff with prices fixed; on instability it publishes `abstain_from_ordering` and leaves the methodology decision to the owner. A financial index is a separate decision.
