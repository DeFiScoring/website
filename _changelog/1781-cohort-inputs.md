## Unreleased — RWA and NFT cohorts refuse contradictory, undated and unlimited inputs (#1781, #171, #172)

- Without a stated limit on the age of a NAV or a floor, nothing is ranked. A
  missing limit used to mean no limit, so a five-year-old value could rank.
- Two observations of the same time that differ are withheld. The result used to
  depend on the order in which they were read.
- A NAV dated after the snapshot is withheld, and supply has an age limit too.
- A sales count of zero sent as a number no longer stops the calculation.
