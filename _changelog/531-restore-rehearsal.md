## Unreleased — Recovery classes, offline restore rehearsal and data-plane test gaps (#531, #144, #146, #196, #199)

- #531: `docs/architecture/recovery.md` lists ten data classes. For each it gives:
  - the system of record;
  - what is immutable and how it is restored;
  - what a code rollback leaves unchanged;
  - an objective that is still to be set after a baseline measurement.

  The platform features it relies on are cited with links and read dates.
- #531: `node scripts/restore-rehearsal.mjs` restores a synthetic dump into an in-memory database and re-applies the corrective ledger.
  - It checks immutable-table hashes, append-only triggers, snapshot evidence, audit continuity, re-revocation, re-deletion and billing that is not re-applied.
  - Production targets are refused. Isolated targets are refused until the register approves them.
  - The test is `test/restore-rehearsal.mjs`. A dated record is in `docs/rehearsals/`.
- #144: a wallet scan writes to none of the observation tables.
- #196: preflight refuses an isolated environment that reuses the production R2 bucket.
- #199: the replay Queue shim drives `applyBatch` through retry and dead-letter.
- #146: every dataset passed to the freshness registry must have a row.
