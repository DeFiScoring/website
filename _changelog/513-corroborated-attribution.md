## Unreleased — Corroborated attribution weight conservation (#513)

When several dated sources attribute one participant to the same entity, group its holding once while retaining the source references. Replayed evidence no longer increases measured weight; conflicting entity assignments remain unattributed. This corrects the synthetic concentration measurement only, without changing class thresholds, published ratings, entity admission or source authorization.

Validation: `common-dimensions` 109/109 (105 existing + 4 regressions), class acceptance 79/79 and evidence manifests 74/74 on synthetic inputs; no deployment or migration.
- 0068 also refuses a role period that is inserted already ended and overlaps the open one.
