## Unreleased — Ranking rules: one rank per asset, real-world assets ranked separately (#161, #164, #165, #171, #828)

- Assets with equal capitalization get distinct ranks, ordered by asset ID. The
  methodology, the demo rankings and the rank-stability harness said they share
  one; the snapshot code already worked this way.
- A token whose primary class is `rwa` is excluded from the general ranking with
  the reason `separate-rwa-cohort`. A stablecoin that also carries the `rwa`
  label is ranked once, in the general ranking.
- An asset with an unrecorded bridge balance stays unranked. The table that would
  store those balances is proposed in `docs/data-contracts/escrow-observations.md`.
- Nothing is published: no ranking has been released and no threshold is set.
