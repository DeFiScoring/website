# Recovery fence: write authority across a D1 restore (#755)

`worker/lib/recovery-fence.js`. **Not bound.** No production binding exists for it, nothing calls it at runtime, and no remote restore has been run.

A D1 restore rewinds every table, so a "who may write" row kept in D1 would be rewound too. Write authority therefore lives in a separate **control record**. In production that is a Durable Object, which is strongly consistent and supports compare-and-set. Tests use `createControlRecord()`, which has the same semantics.

## Record

| Field | Meaning |
|---|---|
| `generation` | the recovery generation; a restore rotates it |
| `state` | `open`, `quiesced`, `reconciling` or `closed` |
| `leases` | writers allowed to commit, and the generation each lease belongs to |
| `history` | quiesce, drain, rotate, close and reopen steps, with who did each and when |

## Sequence

1. **quiesce**: refuse new leases.
2. **drain**: let outstanding writers finish, or cancel them. A cancelled writer is recorded as an unresolved effect.
3. **Restore D1** to the restore point, and note its manifest refs (`restoredRefs`). The bucket is not touched, and no unreferenced object is destroyed.
4. **rotate**: move to the next generation and enter `reconciling`. Every old lease is fenced from now on.
5. **reconcile**: check the restored rows against the bucket, the inventory and the release manifest. It produces a record with a digest.
6. **reopen**: requires the rotated generation, a passing record, and approval evidence that names the record's digest.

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

`worker/lib/reliability/restore-fencing.js` is an earlier model of the same rules over plain objects. Only tests use it. Wire this module, not that one.

**Owner-only, not done here:** choosing and binding the Durable Object, and a remote D1 Time Travel restore drill.
