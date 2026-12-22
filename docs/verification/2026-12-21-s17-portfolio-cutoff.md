# Session 17 — sealed portfolio fixture verification (#847)

Scope: pure observation manifest only. No routes, scheduling, migration, live read, production configuration, or account data change.

## Fixture replay

The existing `test/portfolio-cutoff.mjs` uses synthetic accounts and valuation reads. The same 21 added assertions were run against the original file (blob `4305f05dc8afce6cd76aed8f3501258711e8a1e6`) and the proposed implementation.

| Scenario | Required outcome |
| --- | --- |
| Empty market, token or FX read | Partial; missing input, never a known zero |
| Wallet receipt with malformed rows or missing hash | Partial; no evidence rows published as known |
| Explicit wrong chain or malformed supplied branch | Partial; unread with typed reason |
| Duplicate receipts for the same partition | Partial; identical result in reversed delivery order |
| Repeated policy key | One required partition; same manifest hash |
| Invalid cutoff | Refused instead of producing a manifest |
| Mutation of source rows, branch or client projection | Original evidence and content hash remain unchanged |

Original: 29 passing, 21 failing. Proposed: 50 passing, 0 failing. Existing valid empty wallet reads remain absent; rejected mixed-branch views remain withheld. Correction manifests remain separate.

## Local checks

Node 24.24.0. The test runner's network guard was preloaded. No live upstream or production bindings were used.

| Suite | Result |
| --- | ---: |
| portfolio-cutoff | 50/50 |
| portfolio-membership | 42/42 |
| membership-store-d1 | 66/66 |
| portfolio-store-d1 | 40/40 |
| portfolio-import | 23/23 |
| flow-reconcile | 31/31 |
| loan-health | 26/26 |
| model-compare | 32/32 |
| shared-observation-store-d1 | 41/41 |
| connector-boundary | 6/6 |
| pro-acceptance | 117/117 |
| portfolio-usage-residual | 82/82; 14 not run |
| launch-matrix | 15/15 |
| integration-pi-s36 | 39 pass, 9 known gaps, 0 fail |
| risk-wallet-completeness | 17/17 |
| risk-scan-scope | 9/9 |
| score-boundaries | 439/439 |
| watchlist | 20/20 |
| wallet-score-inputs | 23/23 |

Existing failures reproduced unchanged with the original cutoff implementation: e2e-portfolios (89/90, 8 gaps), e2e-evidence-reports (76/77, 10 gaps), e2e-usage-connectors (nonzero exit during usage-reservation fixtures). This is scoped evidence, not a full CI or release qualification.

## Remaining gates

Private endpoints, caller authorization and purpose binding, real chain source admission, complete block ancestry proof and receipt-hash authenticity remain unverified. Existing fixture sources may omit block metadata; supplied branch metadata is checked structurally, not authenticated. No schema or hash format change is proposed. #847 and parent #843 remain open. #1024 requires the designated owner's quota-authority decision and Session 18 coordination; no tier values or wallet ledger authority were changed.
