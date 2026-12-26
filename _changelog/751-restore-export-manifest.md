## Unreleased — Restore exports are versioned and checksummed; identity links survive a rehearsed restore; revocations kept in R2 (#751, #531)

- `scripts/restore-rehearsal.mjs`: a dump used for restore carries an export
  manifest (`restore-export/1`): schema version, migration ledger head read
  from the dump's `d1_migrations`, restore point, row count and
  order-independent SHA-256 per table, and a checksum of the whole dump.
  `rehearse()` refuses before loading anything when the manifest is missing
  (`export_manifest_missing`) or does not match (`export_manifest_mismatch`,
  with kinds and table names, never row values), or names another schema
  version or ledger head than the restoring code expects. The CLI reads the
  committed `test/fixtures/restore-rehearsal/export-manifest.json`, so the
  trusted immutable hashes no longer come from the dump being restored.
- The synthetic fixture adds wallet links and account identities with
  cascading foreign keys and audit actors. New post-restore checks:
  `relationship_orphaned`, `link_rerevoked` (links revoked before or after
  the restore point, identities unlinked after it) and
  `audit_actor_unattributable`. A naive restore without the corrective ledger
  now fails four named checks. Fixture-only; no deployed database is read.
- Revocation ledger in R2 (owner decision 2026-12-16): new
  `worker/lib/revocation-ledger.js`. Revocations of sessions, API keys,
  wallet links and identity links are appended as create-only,
  content-addressed objects under `revocations/`. Each key holds the
  revocation time and the SHA-256 of the canonical entry. Entries carry no
  secrets and no personal data: session ids and identity subjects are stored
  as digests, and emails, credentials and raw keys are refused. A write
  failure is returned, not dropped. After a restore, every object is
  re-hashed, tampered ones are reported, and the verified revocations are
  re-applied to D1 idempotently. `scripts/restore-rehearsal.mjs
  --revocations r2` rehearses it against an in-memory R2 fake. The R2 binding
  is provisioned by the owner; there is no wrangler change.
- Revocations are now queued for the R2 ledger in the same database write that revokes (migration `0076_revocation_outbox.sql`), and a job copies them every 15 minutes. It records nothing until the owner creates and binds the bucket.
