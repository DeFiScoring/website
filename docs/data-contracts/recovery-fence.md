# Recovery fence: write authority across a D1 restore (#755)

`worker/lib/recovery-fence.js`. **Not bound.** No production binding exists for it, so every publication is refused, and no remote restore has been run.

A D1 restore rewinds every table, so a "who may write" row kept in D1 would be rewound too. Write authority therefore lives in a separate **control record**. In production that is a Durable Object, which is strongly consistent and supports compare-and-set. Tests use `createControlRecord()`, which has the same semantics.

## Record

| Field | Meaning |
|---|---|
| `generation` | the recovery generation; a restore rotates it |
| `state` | `open`, `quiesced`, `reconciling` or `closed` |
| `leases` | writers allowed to commit, and the generation each lease belongs to |
| `history` | quiesce, drain, rotate, close and reopen steps, with who did each and when |

## Sequence

1. **quiesce**: refuse new leases. The control record changes state in one step of its own, not by read and compare-and-set, so lease traffic cannot starve it.
2. **drain**: let outstanding writers finish, or cancel them. A cancelled writer is recorded as an unresolved effect.
3. **Restore D1** to the restore point, and note its manifest refs (`restoredRefs`). The bucket is not touched, and no unreferenced object is destroyed.
4. **rotate**: move to the next generation and enter `reconciling`. Every old lease is fenced from now on. Then copy the record to D1 (`syncWriteFence`).
5. **reconcile**: check the restored rows against the bucket, the inventory and the release manifest. It produces a record with a digest.
6. **reopen**: requires the rotated generation, a passing record, and approval evidence that names the record's digest. Copy the record to D1 again.

**close** may come at any time. From `open` or `quiesced` it also moves to the next generation and drops every lease: a writer that paused before the close must not commit after a reopening. While reconciling, the generation is already new and stays.

## The mutation boundary

`fencedManifest(manifest, control, lease)` wraps the evidence manifest and is the only way evidence rows may change. For each insert or tombstone it:

1. calls `begin`, which checks the generation, the state and the lease and writes a **journal** entry in the same step;
2. makes the change in D1;
3. calls `finish`. If D1's answer is lost, the entry stays `started`: the outcome is unknown, not successful.

A writer can still pause between steps 1 and 2. Its row then lands under a generation the journal has on record, so `reconcile` quarantines it and `servable` never serves it. A row with no journal entry is unexplained and holds reconciliation.

The journal lives in the control record because D1 cannot keep it: a restore would rewind it, and `evidence_objects` has no generation column. It also answers what the restore lost:

| `restoreGaps()` | Meaning |
|---|---|
| `lost_writes` | stored after the restore point; the bytes are still in the bucket |
| `lost_tombstones` | expired after the restore point; the restored row says `stored`, or is gone |
| `unknown_outcomes` | started, never acknowledged |

An expired ref reads as `expired` through the wrapper even when its row is gone, so the store refuses to write it again.

`withGenerations(control, rows)` adds the recorded generation to rows read from D1. Call it before `reconcile` and `servable`. A ref whose only row came from a stale writer stays withheld, even if a current writer later sends the same bytes.

**Cost:** one control-record read per manifest read, and two calls per change. The journal is never pruned; a retention rule is needed before it is bound.

`fencedCommit` is the older check for a single commit callback. It does not journal.

## Publication

`publishSnapshot` (`worker/lib/publication-gate.js`) takes the control record as `control` and publishes only through `fencedPublication`. Without a record, or while it is not `open`, the gate refuses with `restoration-fence` and nothing is written.

1. It takes a lease, then calls `begin` with kind `publish`. The effect names the exact content (`snapshot:<cohort>@<time>#<content hash>`) and its place (`<cohort>@<time>`), which a correction shares with the original.
2. It writes the snapshot and its coverage rows.
3. It calls `finish` and releases the lease. A build the tables refuse is recorded as not public.

The result carries `fence: { generation, current }`. `current` is `false` when a restore rotated the generation in the meantime, and `null` when the record could not be told.

After a restore, `publicationGaps(control, { ...await publishedSnapshots(db), restoredRefs })` compares the journal with D1:

| Field | Meaning | Effect on `reconcile` |
|---|---|---|
| `lost` | public before the restore, gone now; `replaced_by` names the older snapshot readers would get | listed in the record; the approval must state the number (`lost_publications`) |
| `stale` | written after the restore point by an older generation | holds. Snapshots cannot be deleted, so restore again |
| `unexplained` | neither in the restore point nor in the journal | holds |
| `unknown` | started, never acknowledged | for the operator; the row shows the outcome |

`reconcile` does not pass without this check. Lost corrections are published again after reopening.

### The write tests the generation again

`begin` and the D1 write are two steps, and a publication could pause between them for longer than a whole recovery. Migration 0090 and `worker/lib/publication-fence.js` close that gap:

- **D1 keeps a copy** of the control record's generation, version and state (`publication_fence`). `syncWriteFence(db, control, { now })` writes it. An older copy never replaces a newer one, so a delayed sync cannot reopen anything.
- **Every publishing batch starts with a permit** for its own generation (`publication_permits`). D1 refuses the permit unless that generation is current and open, and the whole batch rolls back. The gate then answers `restoration-fence: stale_generation_at_write`.
- **A write without a permit is refused** by triggers on `rank_snapshots` and `coverage_metrics`, once the copy exists.

The copy is not an authority, because a restore rewinds it. Run `syncWriteFence` after each of these steps:

| Step | Why |
|---|---|
| `initialise` | without a copy no permit is given, so nothing can be published |
| `rotate`, after the restore and before `publishedSnapshots(db)` | from here on no old writer can land. What landed before is `stale` in `publicationGaps`. `reconcile` reports `write_fence_not_advanced` if this was skipped |
| `reopen` | until then the new generation cannot publish either |
| `close` | stops writers that already hold a lease |

If `syncWriteFence` answers `copy_is_newer` and no other sync ran, the control record was lost and created again. Stop: its generation is behind what D1 has seen.

**Reads.** While the copy is `closed`, `/api/v1/rankings`, `/api/v1/assets/*/capitalization` and `/api/v1/coverage` answer `registry_unavailable`, because the restore may have brought back a snapshot that was corrected. They read D1's copy, not the control record. Between the restore and the sync they can therefore still serve the restored rows, so run the sync straight after the restore. Responses that a cache already holds are not withdrawn.

If the copy moves on after a snapshot was written but before its coverage rows, the call throws and the outcome is `unknown`. Publishing again under the new generation adds the rows.

Queued work, delayed callbacks and cache entries also carry a generation. `admits()` accepts only items of the current generation while the record is `open`.

## Publication stays closed when

- the control record is lost or was never initialised (`authority_unavailable`): no commits, no leases, nothing admitted;
- the inventory is partial;
- the release manifest is missing, names a ref that is not in the restore point, or comes from a later generation;
- a restored row's bytes are missing or altered.

## Evidence

- `test/recovery-fence.mjs` runs the whole drill twice. Both runs must produce the same reconciliation digest.
- The dated record is `docs/rehearsals/2026-12-16-recovery-fence.json`, a local simulation (`remote_restore: false`). Timings are printed when the drill runs but are not committed, because they depend on the machine.

- `test/workerd-recovery-fence.mjs` runs it twice on local `workerd`: `RecoveryControlDO` (`worker/do/recovery-control-do.js`), D1 restored in place, R2, KV, and a cold start before the rotation. Its record is `docs/rehearsals/2026-12-23-recovery-fence-workerd.json`, also a local simulation.

- `test/reliability-restore.mjs` publishes through the real gate and snapshot tables, and restores a copy of the database that undoes a correction. It also pauses a publication at its write through one and two whole recoveries, and checks the reads.

This is the only restoration fence. The earlier model in `worker/lib/reliability/restore-fencing.js` is removed; its rules are tested against this module.

**Owner-only, not done here:** choosing and binding the Durable Object (`RECOVERY_CONTROL`, read by `recoveryControlFromEnv`), and a remote D1 Time Travel restore drill.
