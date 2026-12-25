## Unreleased — The research pages list real-world assets separately (#1479, #171)

- Real-world assets have their own list on the demo research index, ordered by
  their value at the issuer's net asset value. They no longer appear in the
  general ranking.
- NFT collections are listed by "indicative value" on the index and in its
  exports, not under a market capitalization heading.
- A comparison across lists says so, names each asset's measure and does not mark
  ranks or values as different.
- Coverage figures are now computed from the listed rows. The demo index said
  96.2% where its rows add up to 98.1%.
- The comparison page labels an old market cap "Stale", as the index and the asset
  page already did. It used to show only the date.
- With live reads on (they are off), the research pages ask for the two
  real-world asset cohorts and call their value "at issuer NAV".
- The asset index loads its export code when a reader first exports, not with the
  page. This keeps the page within its script budget.
