# Intel benchmarks for project-specific engineering tasks (INT-054, DeFiScoring/website#1122)

Status: **proposed**. Contract version `1`. This is for the internal
engineering-intelligence system only. It is not a customer-facing feature, holds
no customer or production data, and is not part of the published site (`tools/`
is excluded from the site build).

- Harness: `tools/intel/lib/bench.js` (no network, no imports from `worker/`)
- CLI: `scripts/intel-bench.mjs`
- Contract: `tools/intel/contracts/bench.v1.json`
- Synthetic held-out data: `tools/intel/bench/tasks.synthetic.v1.json` (inputs) and
  `tools/intel/bench/answers.synthetic.v1.json` (expected answers), kept in separate files
- Tests: `test/intel-bench.mjs` (offline, mock runtimes, synthetic fixtures)

```
node --import ./test/lib/net-guard.mjs test/intel-bench.mjs
node scripts/intel-bench.mjs --out bench-result.json          # mock runtime (default)
node scripts/intel-bench.mjs --deterministic --out a.json      # fake clock: byte-identical output
```

**No model has been benchmarked.** This change downloads, installs, runs and
trains no model. It ships only the harness, a mock runtime and synthetic tasks.
The default run answers every task with a constant string, so its accuracy of 0
and its latencies describe the harness. They say nothing about any model. Every
mock result says so in its record: `measured: false`,
`qualification_eligible: false` and `evidence_status: "not_capability_evidence"`.

## Position

```
INT-051 registry (licence, digest) ─┐
                                     ├─> INT-053 route(): only QUALIFIED capabilities with an evidence_ref
INT-054 benchmark result ──review──> evidence_ref
```

The router (`tools/intel/lib/routing.js`, INT-053) serves a model for a task
kind only if the registry entry has `capabilities[kind] = { qualified: true,
evidence_ref }`. A benchmark result is what an `evidence_ref` would point to,
and only after independent review.

### Why the benchmark does not run through the scheduler

To use `createScheduler()`, the model would need a registry entry claiming
`qualified: true` for the kind under test, which is exactly what has not yet been
shown. That is a fake qualification, even when labelled "under evaluation". So
the bench path calls the runtime adapter directly:

- It takes a plain model descriptor `{ model_id, digest }`. It never takes a
  registry entry.
- It sends one request at a time, so latency is not distorted by queueing. It
  enforces each task's `timeout_ms` with its own `AbortController`, and enforces
  the output limit (`max_output_tokens`, `max_output_bytes`) itself.
- It never builds, returns or writes a registry entry. The result record has no
  `qualified` field; a test fails if one appears. It also never creates an
  `evidence_ref`.

Tasks are still checked with INT-053's `validateTask()`: risk levels, ids, token
limits. A task that the router would reject cannot be benchmarked.

## Dataset and held-out isolation

INT-062 pins separate task and answer artifacts and gates access to each.
The harness enforces the content rules below, recorded under `isolation`
in its contract. [Held-out dataset isolation](./heldout-datasets.md)

- **Separate files.** Task inputs and expected answers are in different files.
  `loadDataset()` refuses a task file that has any answer-like key (`answer`,
  `expected`, `solution`, `canary`, `gold`, `label`) at any depth.
- **Validated snapshot.** The loader copies and freezes the tasks, metadata
  and expected answers. It returns a separate copy of the answer map on each
  read so that later edits cannot change the answers used for scoring.
- **Required flags.** Both files' metadata must say `split: "heldout"`,
  `may_train: false`, `may_index: false` and `may_retrieve: false`, or the
  dataset is refused. The metadata must also say `synthetic: true`. Both files
  also carry a `$comment`
  that tells any future indexer or trainer not to use them.
- **Leak check at load.** The dataset is refused (`heldout_leak`) if any of
  these appears in any task's prompt, context or choice descriptions:
  - any answer's canary;
  - an answer literal from any task. Answer literals are: the normalised exact
    value, a citation's `path:line`, the whole expected set, and a regex
    answer's `example`.

  Closed-set tasks such as `classify-failure` must list their answer among the
  declared choices. Only the choice ids are exempt from the check, because the
  answer is one of them by design. A choice's description is checked like the
  prompt, so an answer written into a description is a leak, and so is a label
  anywhere in a log excerpt.

  Because ids are exempt, they are checked on their own rules
  (`invalid_task` or `heldout_leak` at load):
  - an id is an opaque single-line label matching
    `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`, so no whitespace, newlines, paths or
    free text;
  - ids are unique within a task, ignoring case;
  - the approved candidate set is the closed-set answers. An id may equal one of
    them exactly, because closed-set tasks share a label vocabulary, but may not
    embed one inside a longer label;
  - an id may not contain any other answer literal (a free-text exact answer, a
    citation, a list or a regex example) from any task.

  These are literal checks. Semantically equivalent data requires separate
  contamination review.
- **Self-consistent answer key.** The answer key must score its own canonical
  answer as correct, or the dataset is refused (`invalid_answer`). For example, a
  regex answer's `example` must match its own pattern. A regex answer must have
  an `example`, because the leak check needs it.
- **Leak check per request.** Defence in depth: just before each
  `runtime.generate()`, the harness checks the request again.
  - Its key set must be exactly `model_id, prompt, max_tokens, params, signal`.
  - It must contain no canary and no answer literal.

  A forged dataset that slipped past the loader is refused there, and the runtime
  never receives it (this is tested).
- **Answers stay with the scorer.** `loadDataset()` returns the tasks and a
  separate `answerKey` map. The runner calls the runtime with the rendered
  prompt only and scores afterwards. The record stores a sha256 of each output,
  not the text.
- **Contamination signal.** Each answer has a unique canary string. A model
  output that contains any canary is counted in
  `metrics.contamination_suspected`. That count suggests the held-out answers
  reached the model's training or retrieval data.

What the leak check cannot catch: a paraphrase of an answer, or an answer that
can be inferred from the context. Inference from the context is the point of
the task. Set answers are checked only as a whole set, because their individual
paths appear in the diff by design. Single-element sets are therefore avoided.

### Synthetic suite v1

| Kind | Tasks | Scorer | What it asks |
| --- | --- | --- | --- |
| `locate-test` | lt-01..04 | `regex`, `exact` | Which test file covers a module, from a test-layout convention and an alias file |
| `classify-failure` | cf-01..04 | `exact` (closed set) | Map a CI log excerpt to a fingerprint class (`FP-TIMEOUT`, `FP-NET-REFUSED`, `FP-ASSERT`, `FP-OOM`, `FP-SNAPSHOT`) |
| `cite-line` | cl-01..04 | `citation` | `path:line` of a named function in a numbered snippet (one snippet starts at line 120) |
| `summarize-diff` | sd-01..04 | `set_f1` | Files touched by a diff, or only the files with behavioural changes |

All paths, functions, logs and diffs are invented under `fixture-repo/`. The
suite is small (16 tasks), so per-kind accuracy has coarse resolution: 4 tasks
× repetitions. It is a harness fixture, not a measure of fitness for
engineering work.

## Protocol

Every field below is recorded in `record.protocol`. Their canonical JSON (sorted
keys, no whitespace) is hashed as `protocol_sha256`.

| Field | Default | Meaning |
| --- | --- | --- |
| `task_order` | dataset order | Fixed; the list of task ids |
| `seed` | 1122 | Sent to the runtime in `params.seed`. A conflicting seed in `params` is refused. |
| `warmup_runs` | 1 | Calls on the first task before measurement, excluded from every metric |
| `repetitions` | 3 | Trials per task |
| `params` | `{}` + seed | An immutable snapshot of sampling parameters, shared by the runtime calls and the protocol record |
| `max_prompt_bytes` | 65536 | A positive safe integer. A longer rendered prompt refuses the run. |
| `max_output_bytes` | 4096 | A positive safe integer. A longer output produces `output_limit_exceeded`. |
| `scorers` | all four | Scorer set version |

The dataset is identified by `dataset_sha256`, the canonical JSON of the task
file, and by `answers_sha256`. The whole record is identified by `result_id`:
`intel-bench-result/1:<sha256 of the canonical record without result_id>`.

**Reproducibility.** Inject a fake clock (`fakeClock()`), fixed hardware and a
fixed `generated_at`, and the canonical record from a mock runtime is
byte-identical across runs. `scripts/intel-bench.mjs --deterministic` does this,
and both tests check it. A real runtime is reproducible only as far as the model
and its sampling are. The record keeps `params` and per-trial output hashes, so
`consistent` per task shows whether the repetitions agreed.

## Measures

- **Accuracy**: the mean scorer score over all trials, overall and per kind.
  A trial that did not complete scores 0. `correct` counts trials with
  `correct: true`. For `set_f1`, a trial is correct only at F1 = 1.
- **Latency**: p50, p95 and max over completed trials, using the nearest-rank
  method, from the injected clock (`performance.now()` by default).
- **Throughput**: `tokens_per_s` is the sum of `tokens_out` divided by the
  latency of the trials that report `tokens_out`. It is null when no trial does.
- **Failures**: counts per trial outcome (`completed`, `timeout`,
  `runtime_error`, `output_limit_exceeded`, `malformed_output`), plus
  `timeouts` and `failures` (all non-completed). A failing runtime is counted
  and never crashes the run.

### Scorers

All four are deterministic, and none calls a model.

- `exact`: normalised equality. Trims; strips wrapping quotes or backticks and a
  trailing period; collapses whitespace; lowercases. An answer buried in a
  sentence scores 0.
- `set_f1`: F1 between the items in the output and the expected set. Items are
  split on newlines or commas; bullets and numbering are stripped; duplicates
  are removed.
- `citation`: the output must contain exactly one distinct `path:line`. The path
  must match after normalisation, and the line must be within `line_tolerance`
  (default 0). Listing several citations to hit one scores 0.
- `regex`: an anchored full match of the trimmed output.

## Hardware, runtime and model metadata

`hardware` records `platform`, `arch`, `cpu_model`, `cpu_count`,
`total_memory_mb` and `node_version`, from the INT-050 collector and
`process.version`. In a container, memory and CPUs are what the process may
use, not the host's. The CPU name is the cleaned INT-050 name. The
hostname, username, home directory, network interfaces and paths are left out,
because they identify a host or a person. A test checks that the hostname is
absent. `runtime` records `{ kind, name }` and `model` records
`{ model_id, digest }`. A model run should record its digest, which must match
the INT-051 registry.

## Provenance and qualification

| Field | Rule |
| --- | --- |
| `measured` | Requires the built-in monotonic clock, collected hardware metadata, the runtime kind `local-http` or `local-process`, and the sha256 digest of the model. Any other kind, however it is spelled, is unmeasured. |
| `runtime_kind` | The adapter's self-declared `kind`. An adapter with no `kind` is `unknown` and is treated as non-mock |
| `authorization` | The reference given for a non-mock run, otherwise null |
| `authorization_verified` | `true` only when the caller's injected `verifyAuthorization(ref, {runtime_kind, model_id})` returned exactly `true`. No verifier, `false`, a throw or any other value: `false` |
| `clock` | `monotonic` for the built-in clock, `fake` for a caller-supplied clock marked fake, or `injected` for any other caller-supplied clock |
| `qualification_eligible` | Both `measured` and `authorization_verified` |
| `evidence_status` | `not_capability_evidence` or `candidate_pending_independent_review` |

`qualification_eligible: true` means the record may be submitted for independent
review. It does not mean the model is qualified, and nothing in this harness
makes it so.

A runtime whose `kind` is not `mock` is refused with `authorization_required`
unless a well-formed authorization reference is supplied.

**The authorization is verified before anything runs.** `runBenchmark` calls the
injected `verifyAuthorization(ref, {runtime_kind, model_id})` once, before the
first runtime call, warm-up included. A non-mock run proceeds only if it returns
exactly `true`. No verifier, `false`, a throw or a truthy non-boolean all refuse
the run with `authorization_unverified`, and the runtime is never called.

The intended verifier checks the reference against the owner's approval
register. That register does not exist, so there is no default verifier. The
model registry (INT-051) does exist and is a second gate: behind
`runtimeAdapter()` (`tools/intel/runtime/local-run.mjs`) a model is evaluated
only when its rights are reviewed and its loaded revision matches. The CLI therefore fails closed: it refuses every
`--runtime` with `authorization_unverified` (exit 3) before importing the
module, even with a well-formed reference. It checks that `--authorization` is
present and well formed first, also before import. Tests check both with a
module that would leave a marker if imported. Only library callers that inject
a verifier can run a non-mock runtime, and the tests do so only with synthetic
adapters.

## How a future authorized run would work

None of these steps has been done.

1. Licence qualification and a pinned digest for the model are recorded in the
   INT-051 registry, and the acquisition and installation are separately
   authorized. This harness does neither.
2. INT-062 admits a held-out dataset. Until then only the synthetic suite
   exists, and it is a harness fixture.
3. The INT-049 runtime runs behind `runtimeAdapter()` in
   `tools/intel/runtime/local-run.mjs`. For the CLI, an adapter module exports
   `createRuntime()` returning
   `{ kind: "<runtime>", name, generate({ model_id, prompt, max_tokens, params, signal }) }`,
   and it honours `signal`.
4. Run the benchmark:

   ```
   node scripts/intel-bench.mjs --runtime <adapter.mjs> --authorization <approval ref> --model-id <id> --model-digest sha256:<digest> --out result.json
   ```

   Use the real clock: no `--deterministic`. Today this command is refused
   with `authorization_unverified` until a trusted verifier is wired into the
   CLI (INT-049/051).

5. An independent reviewer checks the record: the digest, `protocol_sha256`,
   `dataset_sha256`, the authorization, the hardware and the per-kind metrics. The
   reviewer then decides whether the INT-051 registry entry gets
   `capabilities[kind] = { qualified: true, evidence_ref: "<result_id>" }`. That
   step lies outside this harness and is never automated by it. The reviewer
   also sets the threshold a kind must reach. This change sets none.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Dataset missing held-out flags, not synthetic, mismatched or malformed | `loadDataset` throws `BenchRefusal`; the CLI exits 4 |
| Answer, canary or another task's answer in a prompt or context | `heldout_leak` at load (exit 4), or at request time (run refused, runtime not called for that request) |
| Non-mock runtime without authorization | `authorization_required`; exit 3; runtime not called or imported |
| Non-mock runtime whose authorization the verifier does not confirm, or no verifier | `authorization_unverified` before any call; CLI exit 3 before import |
| Choice id that is not an opaque label, duplicated, or carries an answer literal | `invalid_task` or `heldout_leak` at load; exit 4 |
| Runtime blocks the thread and answers late | Trial `timeout`: the elapsed time is checked too, because the timer cannot fire while the thread is blocked |
| Runtime hangs but honours its abort | Trial `timeout` after `limits.timeout_ms`; the run continues |
| Runtime keeps running after its abort | Run refused with `runtime_ignored_cancel` once `settle_grace_ms` (default 1000) passes; the next trial never starts |
| Runtime rejects or throws | Trial `runtime_error` |
| Runtime returns no `text` | Trial `malformed_output` |
| Output over `max_output_tokens` or `max_output_bytes` | Trial `output_limit_exceeded` |
| Invalid protocol or prompt too large | Run refused (exit 5) |

Trials are strictly one at a time. After a timeout the harness waits up to
`settle_grace_ms` for the runtime to stop. If it does not, the run is refused
rather than letting an abandoned request overlap the next trial and distort its
latency and resources. Because trials are sequential, the scheduler's
concurrency and memory limits do not apply here.

## Limitations

- No model has been benchmarked, and no result here is capability evidence.
- The synthetic suite has 16 small tasks. It exercises the harness and does not
  represent real engineering work. The real held-out set depends on INT-062.
- The leak check is literal. It does not detect paraphrases or semantic
  leakage, and it cannot prove that a model never saw the data during training.
  Canaries only flag contamination after the fact.
- The harness checks the authorization reference's format. Whether it names a
  real, current approval is decided by an injected verifier, and none exists
  yet: it needs the owner's approval register. Until it does, the CLI runs no non-mock runtime and no
  record is eligible.
- `runtime.kind` is self-declared. A runtime that falsely claims `mock` only makes
  its results ineligible. A fake adapter that claims a non-mock kind, run by a
  library caller with a verified authorization, is recorded as `measured`. That
  record is synthetic, not model evidence: it is at most a candidate for
  independent review, and the benchmark never marks a model qualified.
- Latency includes harness overhead and, for a real runtime, any model load on
  the first warm-up call. Warm-up runs on the first task only.
- Token counts come from the runtime adapter and are not verified.
- The request-shape assertion in `guardedRequest()` cannot fail with the current
  code, because the harness builds the request itself. It is a tripwire for
  future edits, and the tests check the request keys on the runtime side.
