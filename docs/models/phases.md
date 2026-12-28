# Which phases run offline, and which wait on licensed data (S05-070)

Owner: Session 05 (models, evidence and validation). Source of truth for inputs: `docs/models/evidence-manifest.json` (#182). `test/class-manifests.mjs` checks that every manifest entry is placed in the input table below, so this page cannot fall behind the manifest.

No collector exists yet (every entry is `not_built`). "Offline" means the phase runs today on synthetic fixtures with no network, no provider and no licence. It does not mean the phase has measured data.

## Pipeline phases

| Phase | Offline today | Needs before real data | Proof |
| :--- | :--- | :--- | :--- |
| Collection (observations) | No: synthetic rows only | Collectors (#182) and the evidence sink (Session 07, #351/#377); licence records (#195) for the licensed inputs below | `test/lineage.mjs` writes synthetic observations |
| Feature computation | Yes, on stored observations | Freshness budgets (#146) | `test/lineage.mjs`, `test/risk-cohort.mjs` |
| Coverage record | Yes | Licence records (#195): an input with none is `licence_missing`; chain-read capabilities per chain family (S05-049, Session 08) | `test/evidence-manifest.mjs`, `test/class-manifests.mjs` |
| Class evaluation | Yes, pure functions | Signed gate artefacts and measured thresholds (the drafts are null) | the six `test/class-*.mjs` suites, `test/class-acceptance.mjs` |
| Decision and bands | Yes | Measured cut-offs | `test/asset-bands.mjs` |
| Snapshot publication | Yes, on the D1 shim | Wiring and route registration through #200 (Session 03) | `test/snapshot.mjs`, `test/risk-cohort.mjs` |
| Reconstruction and export | Yes, including a fresh process from the export file alone | Nothing beyond publication | `test/risk-cohort-reconstruction.mjs` |
| Evidence-view fixtures (#222) | Yes | Nothing; the consumer is Session 06 | `test/fixtures/evidence-view/` |

## Inputs by availability

Licensed: cannot be collected for publication until a licence record exists (#195). Everything else is public, issuer-published or internal, and still needs a collector.

| Class | Licensed (#195) | Issuer-published (access terms per document) | Public or on-chain | Internal or registry |
| :--- | :--- | :--- | :--- | :--- |
| protocol_token | `pt.ladder_depth`, `pt.protocol_owned_liquidity` | `pt.unlock_schedule`, `pt.treasury`, `pt.incidents` | `pt.circulating_supply`, `pt.mint_authority`, `pt.control_facets` | |
| stablecoin | `stb.prices` | `stb.attestations`, `stb.redemption` | `stb.collateral`, `stb.freeze`, `stb.oracle` | `stb.reference` |
| native_crypto | `nat.ladder_depth`, `nat.drawdown` | | `nat.consensus`, `nat.operator_shares`, `nat.client_shares`, `nat.liveness`, `nat.custody` | |
| rwa | | `rwa.legal_claim`, `rwa.issuer_custodian`, `rwa.nav_valuation`, `rwa.reserve_attestation`, `rwa.settlement`, `rwa.gates_recourse` (each with licence or access terms per document, #195) | `rwa.gate_events` | `rwa.review_cadence` |
| nft_collection | `nft.sales`, `nft.bids` | | `nft.supply`, `nft.holders`, `nft.metadata` | `nft.identity` |
| derivative_position | `drv.discount_series` | `drv.counterparty`, `drv.leverage` (each public or issuer-published) | `drv.pool_state`, `drv.validator_set`, `drv.bridge_security` | `drv.relationship`, `drv.underlying_ratings` |

Every class needs at least one licensed or access-controlled input before it can rate a real subject: market liquidity for protocol tokens and native assets, venue prices for stablecoins, marketplace sales and bids for NFT collections, venue prices for receipt, LST and bridged positions, and document access terms for RWA. A pool position has no licensed input of its own, but it needs the rating of every asset in the pool. Until those records exist, every real subject is withheld; no claim of coverage is made.
