## Unreleased — A pack for the two look-through reviewers (#749)

- `docs/validation/lookthrough-review/` states the synthetic sample portfolio and its facts without saying how any link was judged, with a blank form for each reviewer.
- `scripts/validation/lookthrough-review.mjs` compares two filled-in forms and lists every difference. It averages nothing, refuses blank or unusable forms, and never records a review as independent. No review has taken place.
- `test/e2e-evidence-reports.mjs` now checks that every row of the flow page leads to its transaction (#852). The old check could only fail once a flow page existed.
