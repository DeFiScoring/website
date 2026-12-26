## Unreleased — The lending cohort study has a second, independent implementation (#1705, #794)

- A position whose record does not say how long it was watched is now `censored` (`observation_end_unknown`). Before, the study took it as watched long enough and reported distress or no outcome, which also kept it out of the censoring limit that blocks a claim.
- `scripts/oracle/cohort_study_oracle.py` works the study out again from its written rules, without the module's code. `test/quant-oracles.mjs` compares the two on 1,500 random synthetic cohorts. No real position is used, and a real run stays blocked.
