## Unreleased — Class calculation oracle reconciliation (#186)

Offline verification only. Remove the resolved outage discrepancy from the active register and align synthetic fixtures and the independent oracle with the existing holder identity, sourced-attestation and duplicate-measurement rules. Retain unexpected-divergence checks and add explicit negative and redelivery cases.

No production model, rating or class gate changes.

- Each exclusion listed on a class model card now has a rule that publication applies. A subject its class module excludes is withheld with the reason code on the card. Without a class result, the subject is withheld too.
- Seven exclusions on the stablecoin and RWA cards named a reason code that publication never shows. They now say `subject_excluded`, which is what was shown.
- A shadow run now applies each version's exclusions, so its impact report matches what would be published.
