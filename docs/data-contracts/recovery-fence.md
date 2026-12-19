# Recovery fence: write authority across a D1 restore (#755)

`worker/lib/recovery-fence.js`. **Fixture-only.** No binding exists for it, nothing calls it at runtime, and no remote restore has been run.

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

`fencedCommit` re-reads the record immediately before committing. It refuses a stale generation, a revoked lease, or a state that allows no writes, and it refuses when the record cannot be read. That still leaves a small window between check and commit. **Stamping** closes it: each committed row carries its generation. A row that is not in the restore point and has an older generation is a stale writer that slipped through. `reconcile` quarantines it, and `servable` never serves it.

Queued work, delayed callbacks and cache entries also carry a generation. `admits()` accepts only items of the current generation while the record is `open`.

## Publication stays closed when

- the control record is lost (`authority_unavailable`): no commits, no leases, nothing admitted;
- the inventory is partial;
- the release manifest is missing, names a ref that is not in the restore point, or comes from a later generation;
- a restored row's bytes are missing or altered.

## Evidence

- `test/recovery-fence.mjs` runs the whole drill twice. Both runs must produce the same reconciliation digest.
- The dated record is `docs/rehearsals/2026-12-16-recovery-fence.json`, a local simulation (`remote_restore: false`). Timings are printed when the drill runs but are not committed, because they depend on the machine.

**Owner-only, not done here:** choosing and binding the Durable Object, and a remote D1 Time Travel restore drill.
