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
- #531: `--target local-d1` sends the fixture through Wrangler's local D1: seed, export, import into a fresh database, then a round-trip comparison with the export manifest and the same post-restore checks. Every command is local-only, on placeholder databases, with no Cloudflare credentials or stored login and no outbound connection (tested behind a counting proxy). Each step is timed, and `--migrations` times the repository's migrations on an empty local database. The test is `test/restore-rehearsal-d1.mjs`. `docs/architecture/recovery.md` adds owner steps for an isolated D1 with synthetic data, and an R2 binding draft for the revocation ledger that is not applied.
- #144: a wallet scan writes to none of the observation tables.
- #196: preflight refuses an isolated environment that reuses the production R2 bucket.
- #199: the replay Queue shim drives `applyBatch` through retry and dead-letter.
- #146: every dataset passed to the freshness registry must have a row.
- #531: `--dump <file.sql>` runs the same checks offline on a file written by `wrangler d1 export`, such as the isolated D1's export in the owner's steps. The file must hold the fixture's schema and match the export manifest table by table. It is never run as SQL: each line must be a fixture schema statement or an INSERT of literal values in D1's form, rows are inserted with bound parameters, and anything else is refused before anything is loaded. The test is `test/restore-rehearsal-dump.mjs`, on a committed D1 export of the fixture.
