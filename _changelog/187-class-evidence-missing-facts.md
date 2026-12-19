## Unreleased — Class evidence: missing facts never read as favourable (#187, #188, #189, #191, #177)

Every class model remains fixture-only, with its thresholds null. No published output changes.

- Native (#187): an unknown top-venue share lowers confidence (`venue_share_unknown`). Before, it was skipped silently.
- Protocol token (#188): an unknown protocol-owned liquidity share lowers confidence (`protocol_owned_share_unknown`).
- Stablecoin (#189): a reserve attestation counts only when it is dated **and** sourced. The freeze-control fact must be sourced, dated, and dated at or before the evaluation time. Otherwise the `freeze_controls` dimension is `insufficient`, with reason `freeze_fact_missing`, `freeze_fact_unsourced_or_undated` or `fact_after_evaluation_time`. It is never omitted.
- Derivatives (#191): a multisig bridge with an unknown threshold is `insufficient` (`multisig_threshold_unknown`).
- Common dimensions (#177):
  - new `top_n_lp_share` concentration feature (M2-external, not collected);
  - a stated horizon rule: windows look back, and no dimension is a forecast;
  - stale wording in the class-mapping note fixed.
- Tests:
  - class-native 71/71, class-protocol-token 71/71, class-stablecoin 98/98, class-derivative 81/81, common-dimensions 65/65;
  - every new check fails on the previous code.
- Cards: native-crypto, protocol-token, stablecoin-fiat, derivative-positions.
