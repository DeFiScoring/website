## Unreleased — Benchmark harness for internal engineering-intelligence tasks (#1122)

This adds a reproducible benchmark protocol for the internal
engineering-intelligence system. It covers hardware metadata and accuracy and
latency measures. It runs on mock runtimes and synthetic tasks only. No model
was downloaded, installed, run or trained, and none has been benchmarked. Mock
results are marked as not capability evidence.

- 16 synthetic held-out tasks across four kinds: locate a test file, classify a
  CI failure, cite a function's line, and summarise a diff. Inputs and expected
  answers are in separate files. A dataset without the held-out flags
  (`split: heldout`, no training, indexing or retrieval) is refused. So is a
  dataset in which any answer appears in a task's input. The runtime never
  receives answers.
- Fixed protocol: task order, seed, warm-up excluded, repetitions and recorded
  parameters. The result is an `intel-bench-result/1` record with protocol and
  dataset hashes. Validated inputs and runtime parameters are held fixed during
  the run. Deterministic mock runs produce byte-identical records.
- Runs on an injected clock or a test-double runtime are marked unmeasured.
- A non-mock runtime runs only after an injected verifier confirms its
  authorization, before the first runtime call. Otherwise the run is refused
  with nothing executed. No trusted verifier exists yet, so the CLI refuses
  every non-mock runtime before importing it, and no result is eligible. The
  benchmark never marks a model as qualified.
- Choice descriptions are checked for answers like the rest of the prompt; only
  choice ids are exempt. Choice ids must be opaque single-line labels, unique
  within a task, and may carry no answer except an exact closed-set label. A runtime that keeps running after a timeout stops the
  run, so trials never overlap.
- Internal tooling only. No site, Worker, schema or deployment change.
- A late answer from a runtime that blocked the thread is a timeout and is not scored.
- A result counts as measured only for the two local runtime kinds and a model pinned by its SHA-256 digest.
- A benchmark result can become the evidence of a qualification, and a mock or unmeasured one stays marked as synthetic.
