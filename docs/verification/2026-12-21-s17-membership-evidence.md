# Session 17 — membership snapshot and balance evidence (#844)

Scope: pure import resolution and immutable historical membership snapshots. No applied migration, store schema, proof or plan decision, route or production account change.

## Fixture results

Eight new assertions in the existing membership suite were run on the original implementation and the proposed change.

| Case | Required result |
| --- | --- |
| Invalid or unsafe chain identifier | Refused rather than rounded |
| Conflicting equal-priority balance rows | Unknown quantity, preserve all evidence for review |
| Reversed receipt order | Same resolved output |
| Equivalent decimal strings | No invented disagreement |
| Explicit chain/account alias | One canonical balance |
| Malformed quantity, mismatched account or missing asset | Rejected row |
| Source event mutation after snapshot | Previously sealed membership flags remain unchanged |
| Snapshot nested members and flags | Immutable |

Original: 42 passing, 8 failing. Proposed: 50/50 passing. Lower-ranked conflicting import evidence is still retained when the highest-precedence source agrees. No balance averaging or guess at equal precedence. No numerical model or economic interpretation has changed.

## Local verification

Node 24.24.0 with the repository network guard. Existing D1 membership store 66/66, portfolio store 40/40, shared observations store 41/41, Pro acceptance 117/117, portfolio-usage residual 82/82 (14 not run), S18 report oracle 79/79. In the combined local checkout with the independent S17 cutoff, model and receipt patches, portfolio-cutoff 50/50, integration-pi-s36 39 pass / 9 gaps, e2e-portfolios 90/91 / 7 gaps, e2e-evidence-reports 76/77 / 10 gaps. The C16 gain comes from the independent #851 patch, not this membership change. The two end-to-end failures reproduce on the original checkout.

## Open gates

Account-wide quota authority remains an owner decision (#1024) requiring Session 18 coordination. Authenticated route and purpose binding, durable integration with the existing account lifecycle, design and source admission are outside this PR. The equal-priority disagreement now returns null quantity; downstream consumers must treat it as review-required and never as zero. No existing account data or history was written. #844 stays open.
