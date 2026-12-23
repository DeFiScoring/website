# Vault authority and tranche waterfall (R11, #770)

Module `worker/lib/risk/vault-waterfall.js` (`vault-waterfall/1`); test `test/risk-vault-waterfall.mjs`.

- `vaultExposure(vault, market)` returns `current_exposure` (booked) and `reachable` (a scenario, `booked:false`). The reachable amount is `min(cap − current, idle)`; it is 0 when the allocator is disabled or the curator is revoked, and null when the cap is unknown.
- `waterfall(terms, loss)` uses an explicit, reviewed `order` and tranche sizes, and asserts conservation (loss = Σ tranche losses + unabsorbed; Σ residual + Σ losses = capital). With a missing order or unreviewed terms it is `withheld` and the observed holdings are preserved. `seniorityFromName` is always `unknown`.
- `redemptionTiming` covers redemption before and after loss recognition, with an optional queue cap.
- `syncReadings` keeps `convert_to_assets`, the fee-adjusted `preview_redeem` and `max_withdraw` distinct, each carrying its version and source manifest.

## Residual additions (S15, 2026-12-16)

`waterfall` is withheld with `order_not_a_permutation` unless `order` names each tranche of the selected terms exactly once. It is withheld with `tranche_version_mismatch` when `tranche_versions` binds any tranche to a version other than `terms.version`.
