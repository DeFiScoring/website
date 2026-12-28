## Unreleased — Closure audits: ratings state their quantity, and the health-score route has migration notes (#1818, #174, #180, #525, #527)

- Every rating on the evidence, peers, comparison and watchlist reads states its quantity, direction and horizon.
- Each peer row carries the recorded critical condition of that asset, so the asset page can show it.
- The API migration notes map each field of `POST /api/health-score` to its replacement. No removal date is set.
- The model-validation policy records that going without legal advice is an accepted risk for now.
