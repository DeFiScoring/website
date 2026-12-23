## Unreleased — Class models name the evidence behind each factor (#190)

Covers #171, #172 and #187–#192, with synthetic fixtures only. Every class
stays withheld: thresholds are still unset and no gate is signed.

- **RWA:** the legal factor names the priority, instrument and structure it
  read. An instrument that differs from the structure is a conflict. A missing
  instrument or custodian is insufficient. A finding with no reviewer is not
  read, but counterevidence always counts. The attestation type is shown, and
  an unstated reporting period is noted.
- **Stablecoins:** peg results state their window. Reserve evidence shows its
  period, scope and what is missing. Oracle dependencies show source and date.
- **Derivatives:** leverage states its basis. Slashing and bridge factors name
  the relationships they apply to. Liquidity positions name the pool reading
  they were valued from, and a reading taken after the evaluation time is not
  used.
- **NFT collections:** an exclusion shows whether anyone has reviewed it.
- **Cohort rules 2.1.0:** a snapshot uses only steward evidence reviewed by its
  date.
- The residual evidence map goes from 18 gaps to 3, all waiting on #189 owner
  decisions.
