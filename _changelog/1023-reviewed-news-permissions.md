## Unreleased — Require reviewed source permissions for paid analysis (#1023)

The analysis plan records which sources can be used for model ingestion and
why others are unavailable. Paid source analysis uses evidence from the sealed
book and the reviewed source register. Removing or changing the evidence
invalidates the previous model input. Deterministic analysis stays available
when there is no eligible news.
