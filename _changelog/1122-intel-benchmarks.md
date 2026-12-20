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
  dataset hashes. With a fake clock it is byte-identical across runs.
- A non-mock runtime is refused without a well-formed authorization reference,
  checked by the CLI before the runtime module is imported. A result becomes a
  candidate for independent review only when an injected verifier confirms the
  authorization; none exists yet, so no result is eligible. The benchmark never
  marks a model as qualified.
- Choice descriptions are checked for answers like the rest of the prompt; only
  choice ids are exempt. A runtime that keeps running after a timeout stops the
  run, so trials never overlap.
- Internal tooling only. No site, Worker, schema or deployment change.
