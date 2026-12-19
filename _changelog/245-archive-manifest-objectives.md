## Unreleased — Validation archive and objectives: identity, ingestion time, publication gate, consequences (#245, #254)

- A snapshot manifest now resolves only inputs that belong to its own subjects
  and were ingested by its cutoff. An explicitly cited input that a newer
  restatement had already replaced is still accepted and listed (#588).
- Publication is blocked when the archive write fails or an input does not
  resolve; the last complete cohort stays served, labelled stale.
- Freshness objectives carry effective dates and a version history. A missed
  objective applies its documented consequence and changes the public label.
  Cohort growth is refused, by named constraint, without measured headroom.
  Cost per asset is reported before and after an expansion.
- Synthetic figures only: no objective has a number yet.
