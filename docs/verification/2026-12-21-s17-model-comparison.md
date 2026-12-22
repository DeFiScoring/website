# Session 17 — deterministic comparison basis (#851)

Pure fixture contract only. No change to model formulas, model registry versions, plan entitlements, production routes or hosted AI.

## Evidence

The eight added assertions in `test/model-compare.mjs` replay identical synthetic input rows with complete versus partial coverage, different baselines and exclusion lists, missing coverage, incomplete or label-only runs, altered stored output and post-save mutation. A complete versus partial view must not be represented as like-for-like even when the labels or input digest match.

| Test | Original | Proposed |
| --- | ---: | ---: |
| model-compare | 33 pass / 7 fail | 40 pass / 0 fail |
| e2e-portfolios | 89/90, 8 gaps | 90/91, 7 gaps |
| pro-acceptance | 117/117 | 117/117 |
| portfolio-usage-residual | 82/82, 14 not run | 82/82, 14 not run |
| integration-pi-s36 | 39 pass, 9 gaps | 39 pass, 9 gaps |
| s18-pro-report-oracle | — | 79/79 |

Node 24.24.0 with the local network guard. The e2e-portfolios C16 coverage-difference probe becomes a passing check; the unrelated pre-existing failing case and seven remaining gaps are not addressed. No live reads, hosted inference or production state changes.

## Compatibility boundaries

Existing label-only preflight remains available through `incompatibilities`; `compareRuns` requires successful hashed executions with matching input digests. Basis and supplied coverage/exclusions must agree. A model sees detached, immutable JSON inputs; result and pinned comparison JSON are frozen before hashing. A run with changed content fails digest checking. Coverage remains optional for existing fixture call sites, so source-admitted coverage and authenticated routing must still be established by integration. This does not approve a model for financial use. UI/design evidence #833 remains outstanding. #851 stays open.
