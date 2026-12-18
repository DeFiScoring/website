## Unreleased — Rank changes name their cause; backfill findings separate gaps from restatements (#165, #145)

- Comparing two rank snapshots of a cohort now says why each rank moved:
  - a changed price;
  - a changed supply;
  - an eligibility change (the asset entered or left the ranking);
  - a policy version change;
  - displacement (another asset moved past it).
  A change that none of these explains is reported as unattributed. It is
  never silently accepted.
- A backfill's findings now mark each one as `missing` (a page recorded as a
  gap, with its reason) or `restated` (a stored value that has a later
  revision, with every revision listed). Nothing is overwritten.
- The capitalization scenarios now include one dataset where duplicate
  tickers and a stale NFT floor occur together.
