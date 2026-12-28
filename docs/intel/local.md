# Running the intelligence system locally (INT-019 #1087, INT-020 #1088)

Everything under `tools/intel/lib` can run on one machine, without a hosted
account and without a network. This is for trying out, restoring and qualifying
the system. It is not a production store: it has one user and no copy.

## The workspace

`tools/intel/local/workspace.mjs` keeps the database and the three buckets as
SQLite files in one directory. The library code gets the same bindings as in
the Workers.

| Hosted binding | Local file | Same as hosted | Not the same |
|---|---|---|---|
| `INTEL_DB` (D1) | `intel.sqlite` | All migrations, triggers and foreign keys; `batch` is all or nothing; 100 parameters and 2 MB a value at most | No limit on time or database size |
| `INTEL_EVIDENCE` | `evidence.r2.sqlite` | Conditional and checksummed puts; pages of 1000 | No lifecycle rules, locks or versions |
| `INTEL_QUARANTINE` | `quarantine.r2.sqlite` | As above | As above |
| releases | `releases.r2.sqlite` | As above | As above |

- Its files can only be read by the user who made them.
- A workspace inside a git checkout is refused, because its records could then be committed.
- A missing directory is an error. Only `init` makes a workspace.
- Opening a workspace applies the migrations it does not have yet. One that is newer than the checkout is refused.
- To throw a workspace away, delete its directory.

`test/intel-r2-cas.mjs` runs the same scenarios against this bucket and
Miniflare's R2, so the local one isn't kinder.

## Commands

| Command | What it does | Page |
|---|---|---|
| `tools/intel/local/register.mjs` | Imports a Master Register export and links its rows | [master-register.md](master-register.md) |
| `tools/intel/local/collect.mjs` | Collects one workflow run: to files, into the workspace, or (in the hosted collector job only) to the ingest Worker | [collector.md](collector.md#the-collector-command) |
| `tools/intel/local/failures.mjs` | Writes the failure records of one completed run to a file | [failures.md](failures.md#the-capture-command) |
| `tools/intel/local/backfill.mjs` | Backfills a range of runs, and can deliver their artifacts to staged evidence | [backfill.md](backfill.md#the-backfill-command) |
| `tools/intel/local/backup.mjs` | Backs up a workspace and restores it into a new one | [backup-restore.md](backup-restore.md#a-restore-exercise-on-a-workspace) |
| `tools/intel/local/passages.mjs` | Proposes lines of a git commit as knowledge, and checks them again | [context.md](context.md#where-a-passage-comes-from) |
| `tools/intel/local/release.mjs` | Signs releases and revocation notices into the releases bucket | [releases.md](releases.md#releasing-from-a-local-workspace) |
| `tools/intel/local/sync.mjs` | Synchronizes a client, checks it and assembles context | [sync.md](sync.md#the-local-command) |

**Decisions have no command, on purpose.** Merging identities, granting rights
and approving are for authenticated people, through `/review/decide`
([pipeline.md](pipeline.md)). A local command could only take a name on trust.
`test/intel-local-chain.mjs` runs the whole chain with synthetic people.

Every command prints a JSON report without record text, tokens or keys. Exit
codes: 0 done, 1 refused or failed, 2 wrong usage.
