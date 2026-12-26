## Unreleased — Backfill runs report what they did and what they cost (#145, #162, #144)

- A backfill tick in which a partition failed is recorded as `partial` or
  `failed`. It used to be recorded as `ok`.
- The cost record of an ingestion run now covers its backfill, and the rows a
  page stored before it failed.
- New suite on real local D1: every storage call of a tick failing before and
  after it takes effect, a kill and cold restart, two overlapping jobs, budget
  exhaustion, a withdrawn source, and a lasting gap.
