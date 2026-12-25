## Unreleased — Risk completeness, claims, ledgers and validation studies (#760)

Covers #760–#773, #783, #784, #801–#808 and #821–#831.

- Wallet scans write to `health_scores` only when complete (default chains, no failed input). Filtered or interrupted scans are answered with a `scan_scope` and change neither the badge, the history nor the rescore watermark (#760). `test/causal-outage.mjs` and `test/wallet-score-inputs.mjs` now score default-scope scans.
- `scan_scope.positions` names a chain whose Uniswap V3 position count could not be read in `count_unread` and is not `complete`, also when the chain has no batch provider or the read throws. It used to say 0 held, complete. Which scans are stored and every score are unchanged.
- Exact-rational risk modules under `worker/lib/risk/`, each with its own contract:
  - scenario inputs, liquidation replay and governed change (#761–#763);
  - redemption dossiers, bridge ledger, cash allocation and performance ledger (#764–#767);
  - LP, staking, vault waterfall and synthetic leverage (#768–#771);
  - Pro report sections (#783, #784), exit depth (#825), mandate editor (#827) and dated FX treasury (#829);
  - tenant assurance (#822), review telemetry (#802), explanation evaluation and the research assistant (#804, #806), surface parity (#807) and the diligence annex (#808).
- Validation harnesses under `scripts/validation/`: rare-event and alert-bias studies (#772, #773), the evidence register (#821), permitted use (#823), rating stability (#824), as-known replay (#826), rank stability (#828), willingness-to-pay (#801), the mobile study (#805), and pilot and renewal economics (#830, #831). Two independent consumers reconstruct the review interchange fixture (#803).
- Research prototypes in `prototype/risk-pro/` (noindex, no network) for #783, #784, #805–#808, #827 and #829, with browser checks for reflow, keyboard use and recovery.
- Owner-only steps are listed in each `docs/validation/risk/` record. They include recruitment, offers, model runs, independent sign-offs, migrations and production wiring.
