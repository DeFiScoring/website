## Unreleased — Reconstruction ties to the published hash; independent risk oracle; receipt adapter (#179, #183, #746, #175)

- `reconstruct()` echoes the published `item_hash` and `content_hash`, hashes
  the item rebuilt from the recomputed values (`recomputed_item_hash`) and
  reports `hash_equal`. A model family with no evaluator answers
  `evaluator_unavailable` (HTTP 503, `no-store`) instead of throwing. The
  snapshot handler defaults to the new `SNAPSHOT_EVALUATORS` registry and
  answers `null` for paths it does not own. It is still not routed: the route,
  its contract-index facts and its D1 binding are requested from session 03 (#200).
- `test/snapshot.mjs` follows one value with two disagreeing sources and one
  unavailable source from its observations to the published item (#175).
- The reviewer export of an item withheld before evaluation carries its
  registry basis, and `recomputeFromExport` re-derives the reason from it
  instead of copying the published one (#183).
- `test/risk-cohort-oracle.mjs` (new, deferred) recomputes the packet's rated
  and withheld protocol-token outcomes with its own arithmetic, and proves
  statically that it imports nothing it checks. It uses synthetic fixtures only.
  The human independent review stays not performed.
- `receiptFromObservation()` maps a worker observation or a #245 archive entry
  onto a `history-receipt/1` receipt. Fields the envelope lacks are explicit
  unknowns (#746).
- A reconstruction response now states the `as_of` of the item it rebuilds.
