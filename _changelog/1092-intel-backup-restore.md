## Unreleased — Intelligence backup, isolated restore and integrity verification (#1092)

Internal tooling for the isolated Local AI Engineering Intelligence system,
offline and on synthetic data only. Nothing here restores into production,
runs a live backup job or deploys anything.

- New contract `tools/intel/contracts/backup.v1.json`
  (`intel-backup-manifest/1`). It covers canonical JSONL table exports,
  R2 object snapshots, the isolation rule for restore targets and the
  verification codes.
- New library `tools/intel/lib/backup.js`. It backs up an injected D1 table
  list with per-table counts and SHA-256, snapshots R2 objects by key, size
  and digest, and writes a self-hashed manifest. It restores only into an
  isolated, empty target: production identifiers are read from
  `wrangler.jsonc`, and names need an `intel`, `rehearsal` or `local` marker.
  After a restore it verifies counts, hashes, DDL, foreign keys, objects and
  declared references.
- New offline rehearsal `node scripts/intel-backup-rehearsal.mjs` over the
  INT-019 `ei_*` tables (PR #1143) and the quarantine, evidence and releases
  buckets keyed `sha256/<digest>`. It applies the #1143 migrations when
  given them (`--schema-dir` or `INTEL_D1_MIGRATIONS_DIR`) and otherwise
  uses a stand-in schema. Every `ei_artifacts` row must find its object, with
  matching bytes and size. `--out` and `--from`/`--pin` handle bundles on
  disk.
- New runbook `docs/intel/backup-restore.md`. The owner set RPO 24 h and RTO 4 h. Manifests are not signed: their
  hash is recorded outside the bundle and checked as a pin on restore. The schema (#1087) and the R2 layout (#1088) are still open
  dependencies.
- New test `test/intel-backup.mjs` (110/110 on the stand-in schema and on the #1143 migrations), with a deferred entry in
  `test/manifest.json`. Runner registration is proposed via #200.
- Fixed: a backup dropped each object's metadata, so a restored quarantine batch could not be read. Manifest `intel-backup-manifest/2` keeps it, a mismatch is an error, and the rehearsal reads every restored batch back.
- The rehearsal covers all 30 tables, including the pipeline's state. A quarantined object may be absent only when retention recorded its removal.
- A restore checks the kept log heads before it marks the new workspace as usable. Before, a restore stopped between the two left a workspace that opened without that check.
