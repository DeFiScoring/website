## Unreleased — Internal intelligence: rejected-solution memory (#1109)

- `tools/intel/memory/`: a rejected-solution record (`intel.rejected-solution/1`, contract
  `tools/intel/contracts/rejected-solution.v1.json`) that keeps failed or rejected approaches
  separate from approved guidance: its own schema and polarity, a channel decided by both,
  separate query lists and a `REJECTED` render label that quotes record text as data.
- Each rejection carries context (revision and file digests), a reason with evidence, and
  invalidation criteria; `status.mjs` marks it `active`, `stale` (revalidate) or `invalidated`
  (retired) at any revision. No state turns a rejection into guidance.
- Three seed records from this repository's history, two backed by re-run experiments.
  The boundary-table record is stale at current HEAD, because
  `test/score-boundaries.mjs` changed after the revision the record names.
- Internal tooling only; nothing is deployed or published.
- A review date that does not exist, which would have kept a rejection active for ever, is refused. The suite no longer depends on which cited files have changed at HEAD.
- Text from a rejected solution that has not been admitted is labelled as a candidate, not as guidance.
- `tools/intel/memory/admissions.mjs` submits a rejected solution to INT-025 and reads admissions back from its log. A rejection by a reviewer now withholds a record like a revocation does.
- A query for a failure without a fingerprint no longer returns every record.
