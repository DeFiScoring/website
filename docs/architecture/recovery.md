# Recovery of operational data (#531)

Status: **proposed**. Objectives are *to be set after baseline measurement* and approved by the designated owner on record. Nothing here promises that data can be recovered. It describes what has been rehearsed, how, and what is still unknown.

A code rollback does not undo a data change. Migrations are forward-only (#82): a shipped migration is never edited. A bad schema change is fixed by a later corrective migration. A bad data change is fixed by a restore, followed by the corrective replay described below.

## Data classes

The systems of record come from the #193 record (`docs/architecture/data-plane.json`, `system_of_record` and `retention`). One D1 database (`HEALTH_DB`) holds every D1 class today.

| # | Class | System of record | What is immutable | Restore method | What a code rollback leaves unchanged | Objective (loss / time) |
|---|---|---|---|---|---|---|
| 1 | Accounts, sessions and billing state | D1 | Processed billing event ids (append-only) | Restore the D1 dump into a scratch database, verify it, then re-apply the corrective ledger (deletions, revocations, processed billing ids) | Every row written since the restore point, including deletions and revocations | to be set after baseline measurement |
| 2 | User configuration (alerts, watchlists, API keys) | D1 | Nothing; revocations are sticky through the ledger | Same as 1; revoked keys are revoked again from the ledger | Rows and revocations written since the restore point | to be set after baseline measurement |
| 3 | Registry | D1 | Lifecycle events (append-only) | D1 restore; the registry seed (#158) only rebuilds rows the seed defines | Registry edits since the restore point | to be set after baseline measurement |
| 4 | Normalized observations | D1 | Every stored revision; restatements append (#197) | D1 restore, then re-ingest the gap from the sources or the R2 evidence (#196, #145) | Observations stored since the restore point | to be set after baseline measurement |
| 5 | Published snapshots | D1 (index) with R2 evidence | Immutable once published (#118) | D1 restore; each snapshot must reconstruct from its evidence references (#179) | Snapshots published since the restore point | to be set after baseline measurement |
| 6 | Model registry | D1 (versions) and R2 (artifacts) | Every published model version | D1 restore plus the R2 artifact by hash; model and snapshot restore is #246 gate 6 | Model versions activated since the restore point | to be set after baseline measurement |
| 7 | Audit trail | D1 | Append-only; triggers refuse UPDATE and DELETE | D1 restore; the sequence must be continuous (#236) and the triggers still enforced | Audit rows written since the restore point (they must be re-appended from the outbox, never invented) | to be set after baseline measurement |
| 8 | Job state | D1 (`job_runs`, `job_checkpoints`, #142) | Finished run rows | D1 restore; cursors resume from D1, and KV is only a mirror | Runs and cursor moves since the restore point; jobs re-run idempotently (#197) | to be set after baseline measurement |
| 9 | Evidence objects | R2 (content-addressed, create-only) with a D1 manifest | Every object (#196) | Nothing to restore in R2 while the bucket stands. A D1 restore loses manifest rows newer than the restore point; they are rebuilt from the objects' hashes | Objects are never removed by a code rollback | to be set after baseline measurement |
| 10 | Caches | KV | Nothing | Not restored. Rebuilt from D1 and R2; a cold cache is served as a miss, never as empty data | Cache entries; they expire on their TTL | not applicable (rebuildable) |

## Platform features cited

| Feature | What the cited page says | Link | Read |
|---|---|---|---|
| D1 Time Travel | Point-in-time restore to any minute. 30 days retention on Paid, 7 on Free. **Restores in place.** | <https://developers.cloudflare.com/d1/reference/time-travel/> | 2026-12-14, by the designated owner (recorded on #531) |
| D1 export | `wrangler d1 export` writes a `.sql` dump of schema and data, with `--table`, `--no-data` and `--no-schema` | <https://developers.cloudflare.com/d1/best-practices/import-export-data/> | 2026-12-14, by the designated owner (recorded on #531) |
| R2 limits | Object limit 5 TiB | <https://developers.cloudflare.com/r2/platform/limits/> | 2026-12-14, by the designated owner (recorded on #531) |
| R2 bucket locks | Lock rules per prefix keep objects from being deleted or overwritten, for a number of days, until a date, or indefinitely. A bucket with lock rules cannot be emptied until they are removed | <https://developers.cloudflare.com/r2/buckets/bucket-locks/> | 2026-12-19, through the Cloudflare documentation search (#531) |

Re-read these pages before a decision relies on them. Time Travel restores in place and keeps only 30 days. It therefore does not cover a restore into a separate database for verification, or history older than that. The rehearsal below restores an exported dump into a scratch database.

## Rehearsal

`node scripts/restore-rehearsal.mjs` runs offline on a synthetic fixture (`test/fixtures/restore-rehearsal/`), with one command. It never touches a deployed database.

- **Targets.**
  - `local` (default): an in-memory SQLite database.
  - `local-d1`: the same fixture and checks, sent through Wrangler's local D1 simulator first (see "Local D1 round trip" below).
  - `dump`: the same checks on a `.sql` file written by `wrangler d1 export`, for example from the isolated D1 (see "Checks on a D1 export file" below).
  - `isolated`: refused until the `isolated-environment` row in `docs/architecture/prerequisites.json` is approved.
  - `production`: always refused, because restoring production is an owner action, not a rehearsal.
- **Export manifest.** A dump used for restore carries a manifest (`test/fixtures/restore-rehearsal/export-manifest.json`, format `restore-export/1`). It records:
  - the schema version;
  - the migration ledger head, read from the dump's `d1_migrations` table;
  - the restore point;
  - a row count and a SHA-256 for every table, independent of row order;
  - a SHA-256 of the whole dump.

  The restore is refused before anything is loaded if the manifest is missing (`export_manifest_missing`) or does not match (`export_manifest_mismatch`). The mismatch list names kinds, tables and version strings only, never row values. The restoring code can also state the schema version and ledger head it expects, and a consistent export of another version is refused too. The trusted hashes of the immutable tables come from the committed manifest, not from the dump being restored. Regenerate it with `node scripts/restore-rehearsal.mjs --write-export-manifest` only when the fixture is changed on purpose.
- **Steps.**
  1. Verify the dump against its export manifest, then restore it into the scratch database with foreign keys off, as a SQL import does. Foreign keys are switched on afterwards.
  2. Re-apply the corrective ledger, which is the record of what happened after the restore point:
     - accounts deleted after it are deleted again;
     - sessions and API keys revoked after it are revoked again;
     - billing events processed after it are recorded as processed, so a replay skips them and does not re-apply them. An event first received after the restore point has no row in the dump, so its id is added;
     - wallet links revoked after it are revoked again, and identities unlinked after it are unlinked again (#751). Deleting an account cascades to its sessions, keys, wallet links and identities.
  3. Run the post-restore checks.
- **Post-restore checks.**
  - The content hash of every immutable table matches the manifest.
  - Append-only triggers are still enforced, on every row of the audit log.
  - Every published snapshot's evidence references resolve.
  - The audit sequence is continuous.
  - No revoked session or key is active.
  - No deleted account is readable.
  - No processed billing event is applied twice.
  - No session, key, wallet link or identity points at an account that is not there (`relationship_orphaned`, from `PRAGMA foreign_key_check`).
  - A wallet link revoked before the restore point, or revoked or unlinked after it, is not active (`link_rerevoked`).
  - Every audit row's actor is a live account or one the ledger deleted. Audit rows outlive the account and are never dropped (`audit_actor_unattributable`).
- **States.**
  - `passed`.
  - `failed`, naming the check.
  - `refused`, naming the reason. A corrective ledger with an entry of an unknown kind is refused (`ledger_kind_unknown`), because that event would be lost silently. The in-memory form refuses the isolated target even once its register row is approved (`isolated_needs_dump`): use the dump target for it.

Each fixture produces its named check:

| Fixture | Expected |
|---|---|
| Account deleted after the restore point | `account_redeleted`: passes after the ledger; the account is not readable |
| Session and API key revoked after it | `credential_rerevoked`: passes; neither is active |
| Billing event processed after it, in the dump or first received later | `billing_not_reapplied`: passes; a replay applies nothing |
| Tampered immutable row | `immutable_hash_mismatch`: fails, naming the table |
| Snapshot whose evidence reference is missing | `snapshot_evidence_missing`: fails, naming the snapshot |

The result reports recovery time by data class (#531). `load_ms` is the shared dump load. `by_class` gives the verification time for each class in the table above that the fixture exercises: 1 and 2 (the corrective ledger and credentials), 5 (snapshots), 7 (audit) and 9 (the evidence manifest). `unmeasured_classes` names the classes it does not exercise (3, 4, 6, 8 and 10), which are never shown as 0 ms. These are local fixture timings. They are not a recovery-time objective. Each objective in the table is set by the owner from a measurement against an isolated D1 copy.

The test is `test/restore-rehearsal.mjs`. Dated records are kept under `docs/rehearsals/`.

### Local D1 round trip

`node scripts/restore-rehearsal.mjs --target local-d1` (module `scripts/restore-rehearsal-d1.mjs`) sends the synthetic fixture through the D1 tooling a real restore uses, on Wrangler's local simulator only:

1. **Seed.** `wrangler d1 execute <src> --local --file seed.sql`, the fixture as SQL.
2. **Export.** `wrangler d1 export <src> --local --output dump.sql`.
3. **Import.** `wrangler d1 execute <dst> --local --file dump.sql`, into a fresh database.
4. **Verify.** The restored database file is opened (on a copy), and every table is compared with the export manifest: same tables, row counts and hashes (`d1_roundtrip_verified`, which names tables and kinds, never row values; the simulator's own `_cf_*` tables are ignored). Then the corrective ledger and all the post-restore checks above run on it.

With `--migrations` it also applies the repository's migrations (`migrations/`) to a third, empty local database and checks that every file was applied. That step is timed on its own, outside the restore.

Each step is timed (`d1.steps_ms`), the round-trip comparison included (`roundtrip_check`, on its own and not charged to a data class), with the Wrangler version, the dump size and the number of triggers restored. The refusals are the same as for `local`, and they are decided before any process starts. The in-memory `rehearse()` refuses `local-d1` (`local_d1_needs_runner`), so an in-memory run is never reported as a D1 run. A Wrangler step that fails gives `failed` with `wrangler_step_failed`, the step, its exit code and only the last line of its output, cut to 200 characters. An export that writes no dump gives `export_wrote_no_dump`, an import that creates no database `restored_database_not_found`, and a restore that lost what the checks read (a table, a column) `post_restore_checks_errored`, with the round-trip check naming what is missing.

It cannot reach an account or a deployed database, and it makes no outbound connection:

- every command is a `d1 execute`, `d1 export` or `d1 migrations apply` on a placeholder database, with `--local` exactly once, the temporary `wrangler.json` as its only configuration, and no `--remote`, `--preview`, negated `--local`, `--persist-to` or `--cwd` (`assertLocal`);
- the configuration names only placeholder database ids (`00000000-0000-4000-8000-00000000000n`) and no account;
- the child process gets no `CLOUDFLARE_*`, `CF_*` or `WRANGLER_*` variables from outside, and its `HOME`, `USERPROFILE` and config home are the temporary folder, so no stored login (`~/.wrangler` or the XDG path) is read;
- Miniflare's download of request `cf` data (`cf.json` from workers.cloudflare.com, made at every start otherwise) is switched off with `CLOUDFLARE_CF_FETCH_ENABLED=false`;
- all state is in a temporary folder that is removed afterwards.

The test runs the round trip behind a proxy that refuses and counts every connection, and requires zero. With the `cf.json` switch removed it records the connections and fails.

A Wrangler step that times out is killed, but a `workerd` process it started may outlive it; that has not been seen, and it is not handled.

Measured on 2026-12-19 (Wrangler 4.173.1, this fixture, a cloud container): seed 1.21 s, export 1.11 s, import 1.26 s, round-trip comparison 1 ms; the 50 migrations applied in 17.6 s. Record: `docs/rehearsals/2026-12-19-restore-local-d1.json`. These are simulator timings on a 4 KB dump. They say nothing about export or import time on the platform, which is what the objectives need. Test: `test/restore-rehearsal-d1.mjs`.

### Checks on a D1 export file

`node scripts/restore-rehearsal.mjs --dump <file.sql>` (`rehearseDump` in `scripts/restore-rehearsal-d1.mjs`) checks a file written by `wrangler d1 export` against the fixture, the export manifest and the post-restore checks. It runs offline and needs no Wrangler. The first check, `dump_matches_manifest`, requires every schema statement of the fixture (tables and triggers) to be in the file. It also compares every table with the export manifest: tables, row counts and hashes. The corrective ledger and the post-restore checks follow. A changed, missing or tampered row fails, and so does a lost table or trigger.

The file comes from outside the repository, so none of it is ever run as SQL:

- D1 writes one statement per line; newlines inside values are encoded as `replace(..., char(10))`. Each non-empty line must be one of these:
  - the export's `PRAGMA defer_foreign_keys=TRUE;` line;
  - one of the fixture's own schema statements, text for text apart from whitespace;
  - an `INSERT` in D1's exact form, `INSERT INTO "<table>" ("<column>", ...) VALUES(<value>, ...);`. Each value is `NULL`, a number, a string literal, `X'<hex>'`, or `replace()` of a string with `'\n'`/`char(10)` or `'\r'`/`char(13)`.

  Anything else is refused before anything is loaded. That includes another `CREATE` (another table, an index, a view, a `temp.` table, `CREATE TABLE … AS`), `INSERT … SELECT`, function calls in values, comments, and a second statement on a line.
- The schema is created from the fixture's own statements, never from the file's line, and rows are inserted with bound parameters from the parsed values.
- Temporary storage is kept in memory, so nothing is written to disk.
- The file is read as bytes: the recorded size and SHA-256 are the file's own. It must be valid UTF-8 (`dump_not_utf8`), and a file over 64 MiB is refused before it is read (`dump_too_large`).

A refused file gives `dump_rejected`, with line numbers and kinds and never the line's text. A row SQLite refuses gives `failed` with `dump_load_failed`, naming the line and the SQLite code. An error inside the checks gives `failed` with `post_restore_checks_errored`, never a crash.

Because the schema must be the fixture's, this target checks exports of the rehearsal fixture, such as the isolated round trip. It is not built to check an export of another database.

An adversarial review of a first version, which matched only line prefixes and ran each line as SQL, found ways to get a tampered file to pass:

- a `temp.` table shadowing a real one;
- statements after a trigger's `END` or behind a comment;
- `INSERT … SELECT`;
- a recursive `CREATE TABLE … AS` that never returns.

Each is now a test case.

`test/fixtures/restore-rehearsal/d1-export.sql` is the fixture as `wrangler d1 export --local` wrote it (Wrangler 4.173.1). Test: `test/restore-rehearsal-dump.mjs`.

### Isolated D1 (owner steps, not run)

The `isolated` target stays refused until the `isolated-environment` row is approved. These steps are for the owner, with synthetic data only. No production data and no customer data go into an isolated database without a separate owner decision. Nothing below has been run.

1. Create two empty databases in the isolated environment, named so they cannot be mistaken for production, for example `rehearsal-src` and `rehearsal-dst`: `npx wrangler d1 create rehearsal-src` and `npx wrangler d1 create rehearsal-dst`. Record their ids outside the repository.
2. Write the seed: `node scripts/restore-rehearsal-d1.mjs --write-seed seed.sql`.
3. Time each step:
   - `npx wrangler d1 execute rehearsal-src --remote --file seed.sql`
   - `npx wrangler d1 export rehearsal-src --remote --output dump.sql`
   - `npx wrangler d1 execute rehearsal-dst --remote --file dump.sql`
4. Export the restored copy (`npx wrangler d1 export rehearsal-dst --remote --output restored.sql`) and run the checks on it offline: `node scripts/restore-rehearsal.mjs --dump restored.sql --record docs/rehearsals/<date>-restore-isolated-dump.json`. Attach the three timings and the record to #531. The record carries the file's size and SHA-256, not its path.
5. Delete both databases when done: `npx wrangler d1 delete rehearsal-src` and `npx wrangler d1 delete rehearsal-dst`.

The same steps on the dashboard, for a browser operator. Paste this as the prompt:

> You are helping the owner of a Cloudflare account. Work only in the Cloudflare dashboard tab I have open and signed in. Do not change any existing resource. Do not open, query or export any existing database. Do not create API tokens. Do not copy account ids or database ids into the chat.
>
> 1. Open the D1 page of the dashboard (under Storage & Databases). Before creating anything, list the names of the databases that already exist and stop if any is called `rehearsal-src` or `rehearsal-dst`.
> 2. Create a database named `rehearsal-src`, then one named `rehearsal-dst`. Use the default location. Add no binding to any Worker.
> 3. Open `rehearsal-src` → Console. Paste the contents of `seed.sql` that I give you and run it. Report the number of queries run and any error, word for word.
> 4. Run `SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') ORDER BY name;` in the console of `rehearsal-src` and report the list.
> 5. Stop there. Do not export, import, delete or change anything else. Tell me what you created and the time each step took.

The export and import (steps 3 and 4 above) are done by the owner with Wrangler, because the dashboard console is not the export path being rehearsed.

### R2 revocation ledger binding (draft, not applied)

The binding the revocation ledger needs, for the owner to apply after creating the bucket. It is **not** in `wrangler.jsonc`, and this change adds no binding.

```jsonc
// wrangler.jsonc: draft for the owner, not applied
"r2_buckets": [
  {
    "binding": "REVOCATION_LEDGER",
    "bucket_name": "defiscoring-revocation-ledger"
  }
]
```

Owner steps (not run):

1. `npx wrangler r2 bucket create defiscoring-revocation-ledger`.
2. Optionally, add a bucket lock rule on the `revocations/` prefix, so objects cannot be deleted or overwritten on the platform side as well as by the module's create-only write: `npx wrangler r2 bucket lock add defiscoring-revocation-ledger --name revocations-indefinite --prefix revocations/ --retention-indefinite`. A bucket with lock rules cannot be emptied until the rules are removed. Retention is the owner's decision.
3. Add the binding above to `wrangler.jsonc` in its own pull request. The `revocation-ledger` job then starts recording by itself (see "Writer" below); apply migration 0076 first. Add `"revocation-ledger": { cron: "*/15 * * * *", interval_ms: 15 * MIN, owner_issue: "#751" }` to `JOB_CATALOG` (`worker/lib/job-lag.js`) in the same pull request, so that the Health page warns when the job stops or fails. It is left out until then, because a job that is off would show as a gap in the job baseline (#148).

## Revocation ledger in R2

Decision by the owner, 2026-12-16 (#531, #751): production keeps the record of revocations made after a restore point in **R2, append-only**. It lives outside D1 so a D1 restore (Time Travel in place, or an imported dump) cannot roll it back. After a restore it is read and every revocation at or after the restore point is applied to D1 again.

- **Module.** `worker/lib/revocation-ledger.js`: `appendRevocation(bucket, entry, { now })`, `listRevocationsSince(bucket, restorePointMs)`, `reapplyAfterRestore(db, entries)`.
- **Layout.** One object per revocation, at `revocations/<15-digit revoked_at ms>-<sha256>.json`. The hash is the SHA-256 of the entry's canonical JSON, which is the stored body. Keys sort by revocation time, then hash.
- **Entry.** Exactly `kind` (`session`, `api_key`, `wallet_link`, `identity_link`), `id`, `user_id`, `revoked_at` (ISO UTC), `reason_code` and `actor_role`. Session ids and identity `provider:subject` pairs are stored only as `sha256:<hex>` digests (`revocationId()`). Any other field, anything shaped like an email, a credential or a raw API key, and a revocation time in the future are refused, and nothing is written.
- **Create-only.** A key that exists is never overwritten. The module checks with `head`, then writes with `onlyIf: { etagDoesNotMatch: "*" }`. A second write returns `exists`, with `same_content` so that a retry can tell its entry was recorded. The module has no update or delete function.
- **Failures.** A bucket failure returns `write_failed`. The caller must surface it; it is never dropped silently.
- **Read on restore.** `listRevocationsSince` re-hashes every object against its key. A missing, unreadable, altered or invalid object, a malformed key, or a key whose time is not the entry's is reported as a problem (key and reason only) and is not returned as an entry.
- **Re-apply.** `reapplyAfterRestore` is idempotent and returns counts (`revoked`, `already_revoked`, `absent`, per kind). With the production tables (migrations 0006, 0013 and 0015), sessions, wallet connections and identities are deleted, and API keys get `revoked_at` in ms.
- **Binding.** The R2 bucket is **owner-provisioned**. There is no wrangler change and no binding.
- **Writer.** Triggers (migration 0076) put each revocation in `revocation_outbox` in the same write that revokes, whichever handler did it. The `revocation-ledger` job (every 15 minutes, `worker/lib/revocation-outbox.js`) writes the entry to R2 and removes the row only when the ledger holds exactly that entry. A failing bucket never blocks a sign-out: the row stays, the run is recorded as failed, and the next run tries again. Until the bucket is bound nothing is queued and the job does not run.
- **Limits of the writer.** Revocations made before the first run with the bucket, or in the minutes before a restore and not yet copied, are not in the ledger. After a restore, end every session anyway. The triggers do not know who revoked, so `actor_role` is `unrecorded`; the audit log has it. Suspensions, role changes and account deletions are not ledger kinds; see `restore-guard.js` and the corrective ledger.
- **Rehearsal.** `node scripts/restore-rehearsal.mjs --revocations r2` runs the R2 form offline. The fixture's revocations are appended to an in-memory R2 fake (`test/lib/replay.mjs`), then read back, verified and re-applied. Deletions and billing still come from the fixture's corrective ledger. The checks hold the database to the fixture's full ledger, so a missing, partial or tampered R2 ledger fails them. The R2 form adds the check `revocation_ledger_verified`. Test: `test/revocation-ledger.mjs`.

## Coordinated restore (added 2026-12-16)

Some records must come back from the same restore point, because a fact in one is evidenced in another. The groups are listed in `recovery-classes.json`, and the rehearsal enforces them through the `coordinated_restore_point` check whenever a fixture declares per-table restore points.

| Group | Classes | Why they must restore together | After the restore |
|---|---|---|---|
| `identity_and_money` | 1 Accounts, sessions, billing · 2 Configuration · 7 Audit | Mismatched points can revive a revoked key, re-apply a charge, or leave audit rows that name deleted accounts | Re-apply the corrective ledger (deletions, revocations, processed billing ids, configuration edits) and re-append audit rows from the outbox |
| `publication` | 3 Registry · 5 Snapshots · 6 Model registry · 9 Evidence | A snapshot is publishable only when its asset is admitted, its model version exists and every evidence hash resolves in R2 | Revalidate the manifest against R2 and re-append registry events. Publication stays closed until both pass |
| `ingestion` | 4 Observations · 8 Job state | A cursor ahead of the observations leaves a silent gap; a cursor behind them applies data twice | Resume cursors from D1 and re-run idempotently |

Caches (class 10) are rebuilt, not restored.

**Table names.** `tables` in `recovery-classes.json` holds the names of the synthetic fixture. `database_tables` holds the tables of the real database: every table that the listed migrations create belongs to exactly one class. A table without a class would be restored to any point without anyone noticing.

Two foreign keys leave their group. Each has a rule in `links_between_groups`:

| From | To | Rule |
|---|---|---|
| `escrow_observations` (observations) | `registry_deployments` (registry) | Restore the registry to the same point or a later one |
| `evaluation_inputs` (models) | `features` (observations) | Restore the observations to the same point or a later one |

This assignment is a proposal, like the rest of this record. The classes and groups themselves are unchanged.

The coordinated fixture (`test/fixtures/restore-rehearsal/coordinated.json`, checked by `test/restore-coordinated.mjs`) adds four things to the base fixture:
- configuration deletions and edits;
- a registry lifecycle event;
- audit rows re-appended from the outbox;
- per-table restore points.

Its added checks are `config_reapplied`, `registry_reconciled`, `audit_outbox_reappended` and `coordinated_restore_point`. Older fixtures keep their seven checks.

Every recovery objective (RPO and RTO) is `pending_owner` in `recovery-classes.json` until the baseline is measured.

## Migration versus data rollback

| Kind of change | Recovery |
|---|---|
| Additive migration (new table or column) | Corrective migration if needed; no restore. The old code ignores the new schema. |
| Migration that rewrites or drops data | Restore from the point before it, then replay the corrective ledger. Plan the rehearsal before the change ships. |
| Mistaken application write | Restore into a scratch database, verify, then copy back only the affected rows; or Time Travel in place when the whole database must go back. |
| Trigger or constraint change | Corrective migration; the post-restore checks confirm that triggers are enforced. |

## Open items (owner)

- Approve objectives per class after a baseline: database size, export time and restore time on the isolated environment.
- Approve the `isolated-environment` row (#80, #202) so that the rehearsal can run against a real D1 copy.
- Provision the R2 bucket for the revocation ledger (decided 2026-12-16: R2, append-only; see above), and decide where the rest of the corrective ledger lives (account deletions and processed billing ids; the audit outbox #236 is the candidate).
