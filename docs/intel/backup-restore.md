# Intelligence backup, restoration and integrity verification (INT-024, #1092)

Status: **provisional, offline only.** This covers the isolated internal Local
AI Engineering Intelligence system, not the public site or its `HEALTH_DB`.
There is no production restoration, live backup job, scheduler, deployment,
Cloudflare resource or secret. Everything runs on synthetic data in local
emulation: `node:sqlite` stands in for D1, and an in-memory store stands in
for R2.

| Piece | Path |
|---|---|
| Contract (schema ids, formats, isolation rule, codes) | `tools/intel/contracts/backup.v1.json` |
| Library (pure ESM, no network, no `worker/` import) | `tools/intel/lib/backup.js` |
| Offline rehearsal command | `scripts/intel-backup-rehearsal.mjs` |
| Tests | `test/intel-backup.mjs` |

## 1. Open dependencies

- **INT-019 (#1087) and INT-021 (#1089), the D1 schema.** Landed through
  #1143. The library takes the table list as an **argument**: each entry gives
  `{ name, primary_key, references? }`. The rehearsal declares all 30 tables of
  `tools/intel/infra/migrations/` and applies those migrations by default.
  `--schema-dir DIR` or the `INTEL_D1_MIGRATIONS_DIR` variable selects another
  directory, and the report's `schema` says which files ran.
  - A source table missing from the list is reported as `table_not_in_spec`
    and is never skipped silently. `test/intel-verification-020-024.mjs` fails
    when a migration adds a table that the list does not cover.
  - Table names must match the source exactly, including case
    (`table_missing` otherwise).
- **INT-020 (#1088), the content-addressed R2 layout.** Landed through #1143.
  The snapshot works for any key and any number of buckets. The rehearsal uses:
  - three logical buckets: `quarantine`, `evidence` and `releases`;
  - keys of the form `sha256/<digest>`, and `quarantine/sha256/<digest>` for a
    batch stored through INT-016.

  Each object's `customMetadata` and `httpMetadata` are saved and restored. A
  quarantine read verifies that metadata, so manifest version 1, which dropped
  it, restored quarantine objects that could not be read. The rehearsal reads
  every restored batch back through the quarantine library.

  The same bytes can sit in two buckets.
- **INT-001 (#1069), the architecture.** Session 01 has it. Identities and
  environment names should follow it when it lands. Until then, the isolation
  rule in section 3 relies on name markers.
- **Manifest integrity: the pin, not a signature (owner decision,
  2026-12-19).** Manifests are not signed. Instead, each backup's
  `manifest_sha256` is recorded outside the bundle, for example in the Master
  Register (#1089) or the run log, and passed as the pin on restore
  (section 4). A bundle without a recorded pin is not trusted for recovery.
  Signing can be added later on top of `manifest_sha256` if the owner asks.

## 2. What a backup is

`createBackup({ db, r2, tables, createdAt, source, orphans })` returns a
bundle with these files:

```
manifest.json                 canonical JSON, intel-backup-manifest/2, self-hashed
d1/<table>.jsonl              one canonical JSON row per line, sorted by primary key
r2/objects/<sha256>           the bytes of every object, named by digest
```

- **One moment.** A source with a broken foreign key is refused
  (`fk_violation`), and so is one that was written to while it was read
  (`source_changed`). Stop both Workers first.
- **D1 tables.** Each row is written with sorted keys and no whitespace, in
  primary-key order. Values are encoded as follows:
  - integers beyond 2^53 become `{"$int": "…"}`;
  - BLOBs become `{"$b64": "…"}`.

  The manifest records, for each table:
  - the row count, the byte length and the SHA-256 of the file;
  - its DDL (table, indexes, triggers) and the SHA-256 of that DDL;
  - its `AUTOINCREMENT` counter.

  Rows are sorted, so inserting the same rows in another order gives the same
  bytes. The tests check this.
- **R2 snapshot.** For each object the manifest records the key, size and
  SHA-256, read back and re-hashed. If the store keeps a SHA-256 checksum that
  disagrees with the bytes, the backup is refused (`object_checksum_mismatch`).
- **Buckets.** `r2` is one R2-shaped store (logical bucket `default`) or a
  map of logical bucket names to stores. Every manifest object entry names its
  bucket.
- **References.** Columns declared as `r2_key` or `r2_digest` must resolve to
  an object. A reference with `bucket_column` must resolve in the bucket its
  row names.

  For the `ei_*` tables, every `ei_artifacts` row must find its object at
  `object_key` (`sha256/<digest>`) in its own bucket. That object's bytes
  must hash to the row's `digest` (otherwise `reference_digest_mismatch`), and
  its length must equal `size_bytes` (otherwise `reference_size_mismatch`).
  The digest columns of `ei_provenance`, `ei_evidence`, `ei_candidates` and
  `ei_releases`, and those of the register snapshots and sheets, must also find an object in the bucket their row names.

  Foreign keys are checked by `PRAGMA foreign_key_check`
  (`fk_violation`). These include provenance → artifact, evidence →
  provenance and artifact, and candidate-evidence, decision and
  release-member links. `orphans` (`error`, `warn` or `ignore`) decides what happens to
  objects that no row points at. These checks also run on the source, and a
  source with error findings is refused (`backup_incomplete`). Backing up a
  source that is already broken isn't treated as a backup.
- **Determinism.** `createdAt` is passed in and never read from the clock, so
  the same input gives the same manifest bytes.

## 3. Isolation rule (restore targets)

A target is `{ environment, d1: { name, id? }, r2: { name, buckets? } }`.
`buckets` maps logical bucket names to physical names, and every name in it
is checked as well. The rule reads
the production identifiers from the **top level of the root `wrangler.jsonc` at
call time**. It refuses the restore (`target_production_refused`) when any of
these is true:

1. A target name or id matches a production identifier:
   - it equals the production worker name;
   - it equals or contains a production D1 database id or KV namespace id
     (case and dashes ignored);
   - it equals or contains, as a run of tokens, a production D1 database name,
     R2 bucket name or queue name. For example, `defi_health_intel` is
     refused.
2. A name (`environment`, `d1.name` or `r2.name`) contains a production token:
   `prod`, `production` or `live`.
3. A name does not contain an isolation marker token: `intel`, `rehearsal` or
   `local`.
4. A name or id equals one that the live intelligence Workers use (the two
   configs in `tools/intel/infra/`), whatever its case and punctuation.

A token is a lower-cased run of `[a-z0-9]`.

A target that is not described gets `target_unidentified`. A target D1 with
any user table, or any target bucket holding an object, gets
`target_not_empty`. A target with no store for one of the manifest's buckets
gets `bucket_missing`. A
refused restore writes nothing. A restore that fails part-way rolls back the
D1 transaction. If a bucket failed, `objects_written` says how many objects are
already there; the target is then not empty, so use a new one.

## 4. Recovery procedure

Restoring into production is **not** part of this issue. It would need an
owner decision, a separate runbook and a reviewed change. The steps below
restore into an isolated target only:

1. **Choose the bundle and its pin.** Take the bundle directory and the
   `manifest_sha256` that was recorded out of band when the backup was taken
   (for example, in the issue or the run log). A bundle without a pin is
   checked only against itself, and the restore report then carries the warning
   `manifest_not_pinned`. A fully re-sealed forgery passes that check;
   the test `forgery: a fully re-sealed bundle passes …` shows this.
   Whatever the pin, the bundle's SQL runs only if every statement is one
   `CREATE` of the intel object it is filed under (`ddl_not_allowed`).
2. **Check the bundle before touching any target.** Run
   `verifyBundle(bundle, { expectedManifestSha256 })`. It checks:
   - the schema id, the manifest hash and the pin;
   - every table's count, digest and DDL digest;
   - every object's digest and size;
   - that the bundle holds no file the manifest does not name.
3. **Name an isolated, empty target** that passes section 3.
4. **Restore** with `restoreBackup(bundle, { db, r2, target, expectedManifestSha256 })`.
   It runs the checks from steps 2 and 3 again, then:
   1. creates the tables with foreign keys off, in one transaction;
   2. inserts the rows with bound parameters and checked column names;
   3. restores the `AUTOINCREMENT` counters;
   4. creates the indexes and triggers. They come after the rows on purpose.
      The #1143 triggers enforce rules that depend on history. For example, a
      release member must cite the candidate's *current* admitted decision,
      and the rehearsal's `cnd_0002` is admitted, released and then revoked.
      Re-running those triggers on a restore would refuse a legitimate
      backup. This also means trigger-enforced invariants are **not**
      re-validated on restore. The hash chain and the pin protect them; table
      `CHECK`, `UNIQUE` and `NOT NULL` constraints still apply;
   5. writes every object with its SHA-256 checksum;
   6. commits, so a database never looks restored without its objects;
   7. verifies the result.
5. **Verify**, again at any later time: `verifyRestore(manifest, { db, r2 })`.
   It re-derives everything from the target and checks:
   - table counts, digests, DDL and `AUTOINCREMENT` counters;
   - `PRAGMA foreign_key_check`;
   - every object present, with a matching digest and size;
   - no unexpected table or object;
   - every declared reference resolved, plus orphans per the policy.

   It is read-only and idempotent.
6. **Keep the report.** `ok` is true only when there is no error finding.
   Every finding is kept with its code (see the contract), subject and
   detail.

## 5. Isolated restoration rehearsal (offline)

```
node scripts/intel-backup-rehearsal.mjs
```

The command builds the synthetic D1 (the canonical `ei_*` schema) and the three synthetic buckets, takes a backup, verifies the
bundle, restores it into a fresh in-memory target named `intel-rehearsal`,
verifies the restore and prints the JSON report. It exits 0 only when every
step passes. All of its data is synthetic and labelled as such.

```
node scripts/intel-backup-rehearsal.mjs --out DIR          # also write the bundle (DIR must not exist)
node scripts/intel-backup-rehearsal.mjs --from DIR --pin SHA256
node scripts/intel-backup-rehearsal.mjs --schema-dir DIR             # apply other migrations from DIR
INTEL_D1_MIGRATIONS_DIR=DIR node test/intel-backup.mjs               # run the tests on them
```

`--from` reads a bundle from disk, verifies it, restores it into a fresh
in-memory isolated target and prints the report. It writes nothing to disk,
and it exits 1 on any finding of severity error.

## 6. What is not done

- No production restoration, and no restore into anything that fails section 3.
- No live or scheduled backup job, no Cloudflare resource, binding, bucket or
  database, no deployment, and no credential.
- A restore into real D1 is not tested. D1 cannot turn off foreign keys
  inside a transaction (`PRAGMA defer_foreign_keys` is the D1 equivalent),
  and it rejects more than 100 bound parameters per statement. One row per
  statement stays inside that limit, but a real-D1 adapter must be checked
  before use.
- REAL values that hold whole numbers are written as integers (`1.0` becomes
  `1`). A REAL column converts them back on restore. A column without
  affinity would store an integer, and the export would still be identical.
- Views and virtual tables are not backed up. The #1143 schema has none.
- Trigger-enforced invariants are not re-validated on restore (section 4).
- The manifest is not signed, by owner decision. A fully consistent forgery is caught only by the pin recorded outside the bundle (section 1).

## 7. RPO and RTO

Set by the owner on 2026-12-19:

| Objective | Target | What it means here |
|---|---|---|
| RPO, how much data may be lost | **24 hours** | At least one verified backup (D1 export plus R2 manifest, with its pin recorded) every 24 hours. |
| RTO, how long a restore may take | **4 hours** | From the decision to restore to a verified store, following section 5. |

These are targets for this internal engineering tool. They are not yet
backed by a running job. A scheduled daily backup, its monitoring, and
retention of past bundles are separate work that needs owner authorization.
No live job exists. The rehearsal (section 6) runs in well under a second on
synthetic data. Its time says nothing yet about meeting the 4-hour RTO on
real volumes; that needs a timed rehearsal at realistic size.

## A restore exercise on a workspace

The rehearsal above uses made-up rows in memory. This exercise uses a
[local workspace](local.md), so files on disk, with whatever it holds.

1. Back up. Write down `manifest_sha256` and keep it apart from the bundle.

   ```bash
   node tools/intel/local/backup.mjs create --workspace <dir> --out <bundle-dir>
   ```

2. Check the bundle against that value.

   ```bash
   node tools/intel/local/backup.mjs verify --from <bundle-dir> --pin <sha256>
   ```

3. Restore into a new directory. An existing one is never written into.

   ```bash
   node tools/intel/local/backup.mjs restore --from <bundle-dir> --pin <sha256> --workspace <new-dir> --heads <heads-dir>
   ```

4. Compare. `register.mjs status` lists snapshots, identities and heads; `register.mjs link` compares each register row with its raw file and must create nothing.

With `--heads`, a bundle older than the newest [recorded heads](log-heads.md)
is refused, because decisions made after it would be lost without a word. To
accept that loss, restore without `--heads`, look at what is missing, and start
a new heads directory with `--first-heads`.

A restore that fails or is stopped leaves no usable workspace.
`test/intel-local-backup.mjs` runs all of this, with damaged, exchanged and old
bundles, and with a reviewed merge and its split (#1166), which come back
exactly and also follow from the event log alone.

**Finish interrupted runs first.** `create` reports `waiting_receipts` when a
collected batch still waits to be processed. A bundle holds no ingest keys, so
after a restore such a receipt can never be verified. Collect that run again,
then make the backup.
