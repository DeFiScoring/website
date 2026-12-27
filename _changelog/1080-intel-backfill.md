## Unreleased — Internal intelligence: historical CI backfill with checkpoints (#1080)

- `tools/intel/lib/backfill.mjs` walks one workflow's history in fixed `created` windows, oldest first, and splits windows that pass GitHub's 1000-result list cap. For each run it reads every attempt and its jobs, and collects the expected artifacts through the INT-011 collector.
- A versioned checkpoint is saved after every run. An interrupted backfill resumes at the run it was on, and a checkpoint for another repository, workflow, range or version is refused.
- Records go to a content-keyed store, so a replay adds nothing twice and a conflicting record is kept and reported.
- Rate limits are waited out up to 60 s, then the backfill pauses with `resume_after`.
- Missing evidence (expired, absent, unreadable or rejected artifacts, unreadable attempts or jobs, truncated windows) is recorded as `ci.evidence-gap`.
- `tools/intel/contracts/backfill-checkpoint.v1.json` is the versioned contract (`intel.backfill-checkpoint/1.0.0`, provisional until INT-007). `docs/intel/backfill.md` documents it.
- `test/intel-backfill.mjs` runs 83 offline checks. Internal only: no workflow, schedule, secret or production file changes.
- Contract 1.1.0: `ci.backfill-run` and `ci.backfill-attempt` carry `ci_run` and `ci_attempt`, the ids of the matching INT-007 (#1075) records. `test/intel-backfill.mjs` now runs 85 checks.
- Contract 1.2.0. CI24-06: a read or download that fails with a network error, 5xx, 401 or 403 stops the backfill as `failed` with its cursor unmoved, instead of becoming a gap. CI24-03: at most 500 MiB of artifacts per call. `test/intel-backfill.mjs` now runs 102 checks.
- Contract 1.3.0. Artifacts of earlier attempts are collected and bound to their own attempt, and an expected name may hold `{attempt}`, as `tests.yml` names them. Before, every such artifact was refused or missed.
- A listing of runs, jobs or artifacts that ends before its own total is recorded as a gap. A checkpoint that says `done` before the end of its range is refused, and a cursor past the end of a listing no longer skips runs.
- Requests stop after 30 seconds without an answer. A pause follows the server's wait, up to one day.
- Accepted records can be handed to ingestion through an `ingest` function, in the same batches after an interruption.
- Branch names, job names and gap details are stored redacted.
- `tools/intel/local/backfill.mjs` is the backfill command. It keeps its records and checkpoint as files in the local workspace, so the same command goes on after any interruption, adds nothing twice, says when to go on after a rate limit, and sums up what evidence is missing.
- With `--deliver` it sends each trusted artifact through the local pipeline to staged evidence. An artifact that does not become evidence is recorded as a gap with its reason.
- `test/intel-local-backfill.mjs` covers the command offline.
