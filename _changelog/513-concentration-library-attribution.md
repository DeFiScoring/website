## Unreleased — Shared concentration library and dated attribution (#513)

- `worker/lib/concentration.js` (pure): top-n share, HHI, effective number, threshold count, Gini and normalized entropy. Each figure names its level (`address`, `operator`, `entity`) and its unattributed share, and is reported under two bounds (unattributed participants independent, or one entity). Attributions are dated, labelled and keyed with `holderKey`. An attribution that is expired, not current, of an excluded method, below the stated confidence floor or conflicting is left unattributed. No parameter is defaulted.
- `class-native.topShare` and `class-nft.holderConcentration` delegate to the library with identical outputs. `topNShare`, `operatorConcentration` and the look-through HHI are unchanged and shown equivalent on their fixtures. No expected value changed.
- Contract `docs/data-contracts/attribution.md`. The `registry_attributions` table and three entity kinds are requested from #200; this change adds no migration.
- Tests: section 8 of `test/common-dimensions.mjs` and a `#513` section in `test/lookthrough.mjs`.
