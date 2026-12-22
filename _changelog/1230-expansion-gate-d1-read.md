## Unreleased — fail closed on invalid expansion evidence and bound ranking lineage reads (#1230, #170, #166)

- Reject negative or unsafe numeric metrics, impossible withheld ratios, and duplicate UTC snapshot days, including at the first day of the latest seven-day window. The 25 → 50 → 100 policy and all unset thresholds are unchanged.
- Fetch cited observation metadata in batches of at most 90 bound D1 parameters so `include=all` pages above 100 assets return their rows rather than an unavailable response.
- The reproducible synthetic cohort fixture now checks actual HTTP 200 responses, the 150/152-row pages, price lineage across batches, and snapshot immutability and rollback. No live coverage is asserted and no migrations or deployment configuration change.
