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

Re-read these pages before a decision relies on them. Time Travel restores in place and keeps only 30 days. It therefore does not cover a restore into a separate database for verification, or history older than that. The rehearsal below restores an exported dump into a scratch database.

## Rehearsal

`node scripts/restore-rehearsal.mjs` runs offline on a synthetic fixture (`test/fixtures/restore-rehearsal/`), with one command. It never touches a deployed database.

- **Targets.**
  - `local` (default): an in-memory SQLite database.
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
     - billing events processed after it are marked processed, so a replay skips them and does not re-apply them;
     - wallet links revoked after it are revoked again, and identities unlinked after it are unlinked again (#751). Deleting an account cascades to its sessions, keys, wallet links and identities.
  3. Run the post-restore checks.
- **Post-restore checks.**
  - The content hash of every immutable table matches the manifest.
  - Append-only triggers are still enforced.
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
  - `refused`, naming the reason.

Each fixture produces its named check:

| Fixture | Expected |
|---|---|
| Account deleted after the restore point | `account_redeleted`: passes after the ledger; the account is not readable |
| Session and API key revoked after it | `credential_rerevoked`: passes; neither is active |
| Billing event processed after it | `billing_not_reapplied`: passes; a replay applies nothing |
| Tampered immutable row | `immutable_hash_mismatch`: fails, naming the table |
| Snapshot whose evidence reference is missing | `snapshot_evidence_missing`: fails, naming the snapshot |

The result reports recovery time by data class (#531). `load_ms` is the shared dump load. `by_class` gives the verification time for each class in the table above that the fixture exercises: 1 and 2 (the corrective ledger and credentials), 5 (snapshots), 7 (audit) and 9 (the evidence manifest). `unmeasured_classes` names the classes it does not exercise (3, 4, 6, 8 and 10), which are never shown as 0 ms. These are local fixture timings. They are not a recovery-time objective. Each objective in the table is set by the owner from a measurement against an isolated D1 copy.

The test is `test/restore-rehearsal.mjs`. Dated records are kept under `docs/rehearsals/`.

## Revocation ledger in R2

Decision by the owner, 2026-12-16 (#531, #751): production keeps the record of revocations made after a restore point in **R2, append-only**. It lives outside D1 so a D1 restore (Time Travel in place, or an imported dump) cannot roll it back. After a restore it is read and every revocation at or after the restore point is applied to D1 again.

- **Module.** `worker/lib/revocation-ledger.js`: `appendRevocation(bucket, entry, { now })`, `listRevocationsSince(bucket, restorePointMs)`, `reapplyAfterRestore(db, entries)`.
- **Layout.** One object per revocation, at `revocations/<15-digit revoked_at ms>-<sha256>.json`. The hash is the SHA-256 of the entry's canonical JSON, which is the stored body. Keys sort by revocation time, then hash.
- **Entry.** Exactly `kind` (`session`, `api_key`, `wallet_link`, `identity_link`), `id`, `user_id`, `revoked_at` (ISO UTC), `reason_code` and `actor_role`. Session ids and identity `provider:subject` pairs are stored only as `sha256:<hex>` digests (`revocationId()`). Any other field, anything shaped like an email, a credential or a raw API key, and a revocation time in the future are refused, and nothing is written.
- **Create-only.** A key that exists is never overwritten. The module checks with `head`, then writes with `onlyIf: { etagDoesNotMatch: "*" }`. A second write returns `exists`, with `same_content` so that a retry can tell its entry was recorded. The module has no update or delete function.
- **Failures.** A bucket failure returns `write_failed`. The caller must surface it; it is never dropped silently.
- **Read on restore.** `listRevocationsSince` re-hashes every object against its key. A missing, unreadable, altered or invalid object, a malformed key, or a key whose time is not the entry's is reported as a problem (key and reason only) and is not returned as an entry.
- **Re-apply.** `reapplyAfterRestore` is idempotent and returns counts (`revoked`, `already_revoked`, `absent`, per kind). With the production tables (migrations 0006, 0013 and 0015), sessions, wallet connections and identities are deleted, and API keys get `revoked_at` in ms.
- **Binding.** The R2 bucket is **owner-provisioned**. This change makes no wrangler change and registers no binding. Writing entries from the revocation handlers waits for that binding.
- **Rehearsal.** `node scripts/restore-rehearsal.mjs --revocations r2` runs the R2 form offline. The fixture's revocations are appended to an in-memory R2 fake (`test/lib/replay.mjs`), then read back, verified and re-applied. Deletions and billing still come from the fixture's corrective ledger. The checks hold the database to the fixture's full ledger, so a missing, partial or tampered R2 ledger fails them. The R2 form adds the check `revocation_ledger_verified`. Test: `test/revocation-ledger.mjs`.

## Coordinated restore (added 2026-12-16)

Some records must come back from the same restore point, because a fact in one is evidenced in another. The groups are listed in `recovery-classes.json`, and the rehearsal enforces them through the `coordinated_restore_point` check whenever a fixture declares per-table restore points.

| Group | Classes | Why they must restore together | After the restore |
|---|---|---|---|
| `identity_and_money` | 1 Accounts, sessions, billing · 2 Configuration · 7 Audit | Mismatched points can revive a revoked key, re-apply a charge, or leave audit rows that name deleted accounts | Re-apply the corrective ledger (deletions, revocations, processed billing ids, configuration edits) and re-append audit rows from the outbox |
| `publication` | 3 Registry · 5 Snapshots · 6 Model registry · 9 Evidence | A snapshot is publishable only when its asset is admitted, its model version exists and every evidence hash resolves in R2 | Revalidate the manifest against R2 and re-append registry events. Publication stays closed until both pass |
| `ingestion` | 4 Observations · 8 Job state | A cursor ahead of the observations leaves a silent gap; a cursor behind them applies data twice | Resume cursors from D1 and re-run idempotently |

Caches (class 10) are rebuilt, not restored.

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
