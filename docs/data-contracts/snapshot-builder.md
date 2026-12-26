# Rank snapshot builder and the immutable copy

Issue: #165 (storage rules: #114, #196). Code: `worker/handlers/build-snapshot.js` and `worker/lib/snapshot-archive.js`. Test: `node test/build-snapshot.mjs`, on synthetic rows and an in-memory bucket.

The job builds the rank snapshot of a declared time from stored rows and publishes it if the [publication gate](cohort-assembly.md#the-gate) allows. It calls no provider.

**State today.** The job is off, nothing is declared, no cron line starts it and no bucket is bound. It has never run against production data.

## Turning it on

| Needed | Who |
|---|---|
| Cron line `track("build-snapshot", (run) => runSnapshotBuild(env, { run }))` and its `JOB_CATALOG` entry. Once an hour is enough | Integrator, through #200 |
| R2 binding `EVIDENCE_BUCKET` (#80) | Owner |
| Durable Object binding `RECOVERY_CONTROL`, initialised once ([recovery-fence.md](recovery-fence.md), #755). Without it the job waits with `restoration-fence` | Owner |
| A calibrated source policy (#161) | Owner |
| A declared cohort, source register, thresholds and records, in [rank-publications.json](rank-publications.json) | Owner, by reviewed pull request |
| `RANK_SNAPSHOT_JOB_ENABLED = "1"` | Owner |

Outside production the job also needs `RANK_SNAPSHOT_ALLOW_NON_PRODUCTION = "1"`. Set it only for an isolated database.

## The declaration

`rank-publications.json` ships empty. One problem in it stops the whole tick with `declaration_invalid`.

- `sources`: the source register that the source policy reads: `source_id`, `kind`, `attests`, `licence_class`, `independence_group`.
- `cohorts`: `cohort_id`, `size`, `cadence_s`, `max_observation_age_s`, `gates` and a `decision_ref`. Only `fungible` is accepted. RWA and NFT cohorts have their own measures.
- `publications`: per snapshot, `cohort_id`, `snapshot_at`, `reconstruction` and `approval`, in the shape the gate reads. The approval names the owner by role.

## One tick

1. **Time.** The snapshot time is the latest multiple of `cadence_s`, in UTC. Older times that have records and are newer than the current snapshot are tried too, oldest first, at most three times per tick.
2. **Crawl.** Every partition of every declared source must have completed a read at or after the snapshot time, according to the ingestion checkpoints (#144). Otherwise the state is `crawl-incomplete`, nothing is built, and the last published snapshot stays current. The result gives its age.
3. **Build.** The rows are read as known now. The same rows give the same content hash.
4. **Gate.** Without matching records the state is `awaiting-records`. This is a normal outcome. Nothing is stored; the `job_runs` row gives the content hash and rank digest that a reviewer and the owner need.
5. **Copy.** The immutable copy is written, read back and rebuilt. If any of that fails, the snapshot is not published.
6. **Publish.** The snapshot, its rows and its coverage rows are stored.

A repeated tick changes nothing. If a published snapshot lacks its coverage rows or its copy, the next tick rebuilds it as known at its publication time and adds only what is missing.

**A late correction voids the approval.** If a dispute or a restated observation changes the content after the review, the content hash changes and the records no longer match. New records are needed.

**Restatements** are not made by this job. A published snapshot is corrected with `publishSnapshot` and `restates`.

**Bridged assets** are ranked only from stored [escrow balances](escrow-observations.md). That table is empty, so they are withheld.

## The copy

One object per snapshot content, under `replay/` in the evidence store: canonical JSON with `format` (`rank-snapshot-archive/1`), `input`, `header` and `rows`.

- Its name is the SHA-256 of its bytes. Writes are create-only, and a read whose bytes do not match the name returns nothing.
- It holds no publication time, revision or snapshot id, so writing the same content again is a no-op.
- Its manifest row has `evidence_type = rank_snapshot`, `source_id = rank-cohort:<cohort>`, `observed_at` = the snapshot time and `sub_kind` = the content hash. That is how it is found.
- It carries prices and supplies, so it records no licence class and the store reports it as restricted.
- `scripts/replay-rank-snapshot.mjs` reads the bytes as they are. The admin evidence lookup with `verify=1` rebuilds it and returns only the result.

An expired copy stays on record as expired and is not written again.

## Rollback

Unset `RANK_SNAPSHOT_JOB_ENABLED`. Published snapshots stay readable.
