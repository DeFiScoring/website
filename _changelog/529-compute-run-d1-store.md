## Unreleased — Offline computation runs: D1 store and admin import handler (#529)

Nothing runs in production from this change alone: the handler is not routed.

- `migrations/0044_compute_runs.sql` adds five tables for runs, transitions,
  completion credentials, outputs and refused deliveries. It is additive, in
  the slot reserved on #200.
- New `worker/lib/compute-run-d1.js`: the D1 store. A state change and its
  transition row are written together, and outputs go to the evidence store.
- New `worker/handlers/admin/compute-import.js`: imports one verified result.
  It needs `model.propose`, a reason and the run's single-use completion
  credential, and writes an audit row before and after.
- Two deliveries that race for one completion credential can no longer both
  use it. A repeated or malformed output path is now refused.
- An import still changes no active model version and no published snapshot.

The contract page now explains `run_id_mismatch` and `result_not_succeeded`,
and a test checks that it names every declared rejection reason.
