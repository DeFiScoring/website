## Unreleased — rank snapshot builder job and an immutable copy of each published snapshot (#1601, #165)

`main` could build, check and publish a rank snapshot, but no job did it, and a published snapshot existed only in the database. Nothing is published by this change: the job is off, its declaration is empty and no cron line starts it.

- `worker/handlers/build-snapshot.js`: builds the snapshot of the latest declared time once every declared source has been read completely, and publishes it only if the publication gate allows. A repeated tick changes nothing. While the crawl is incomplete, the last published snapshot stays current.
- A correction after the review changes the content hash, so the earlier approval no longer holds.
- `worker/lib/snapshot-archive.js`: writes the input, header and rows under the SHA-256 of their bytes before the snapshot becomes public. Without a verified copy, nothing is published.
- `docs/data-contracts/rank-publications.json`: the cohorts, sources, thresholds and approvals the owner declares. It ships empty.
- The admin evidence lookup rebuilds a snapshot's copy when asked to verify it.
- Contract: `docs/data-contracts/snapshot-builder.md`. Test: `test/build-snapshot.mjs`.
