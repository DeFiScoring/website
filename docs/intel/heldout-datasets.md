# INT-062 restricted held-out evaluation datasets

This package pins synthetic evaluator fixtures and answers as separate artifacts. It gives an authorized runner a single task projection and keeps the answer map in the authorized scoring path. The claim was audited against `main` commit `26f42ddbb7ad78f2b39f32ef32b86e3d1dd9f65c`. Verification used updated base `a34f5dc801d69f13d1dc8ffe292ca4a0a2a62337`. [Issue #1130](https://github.com/DeFiScoring/website/issues/1130)

| Dependency | Use |
| --- | --- |
| INT-023 | The intake gate denies held-out material before evaluating ordinary use rights. [Issue #1091](https://github.com/DeFiScoring/website/issues/1091) · [PR #1150](https://github.com/DeFiScoring/website/pull/1150) |
| INT-025 | The trusted evaluator host supplies the independently approved manifest digest. The admission implementation is pending. [Issue #1093](https://github.com/DeFiScoring/website/issues/1093) |
| INT-061 | A sandbox workspace contains only task projections. The evaluator retains the manifest, source files and answer store outside that mount. [Issue #1129](https://github.com/DeFiScoring/website/issues/1129) · [PR #1211](https://github.com/DeFiScoring/website/pull/1211) |
| INT-054 | Reuses task and answer validation, contamination checks, prompt rendering and scoring. [Issue #1122](https://github.com/DeFiScoring/website/issues/1122) · [PR #1270](https://github.com/DeFiScoring/website/pull/1270) |

## Pin the evaluator artifacts

Import `pinHeldoutDataset` from `tools/intel/lib/heldout-datasets.js`. It takes the separately stored UTF-8 task and answer documents as strings. Both use the matching INT-054 dataset ID and version and carry these flags.

```json
{"split":"heldout","may_train":false,"may_index":false,"may_retrieve":false,"synthetic":true}
```

Packaging runs the benchmark's validation and contamination checks before returning the manifest. The manifest pins the raw UTF-8 bytes and canonical JSON of both artifacts and the canonical JSON of every task. The manifest digest is over the canonical manifest JSON. Approve the digest separately in the evaluator host. Assign a new version whenever the dataset changes. The approved digest prevents a replaced manifest from silently changing a version's content.

`tools/intel/contracts/heldout-datasets.v1.json` describes the contract. The checked-in `tools/intel/bench/manifest.synthetic.v1.json` is a reproducible pin for the existing synthetic examples. Keep restricted operational data outside the repository and store only the task projection in the runtime workspace.

## Separate runner and scorer access

```js
const dataset = openHeldoutDataset({
  manifest,
  approved_manifest_sha256,
  readTasks,
  readAnswers,
  authorize,
});

const task = dataset.taskForRunner(runnerPrincipal, taskId);
const scorerDataset = dataset.datasetForScorer(scorerPrincipal);
```

The evaluator host owns authentication, independent manifest approval and the two file readers. An explicit, synchronous `authorize(principal, scope)` handles `read_task` and `score_dataset` separately. The scope binds each decision to the dataset ID, version and approved manifest digest. Task reads also include the requested task ID. Missing authorization, errors and decisions other than boolean `true` deny access before either reader is called.

The runner projection is a single rendered prompt, its task pin and limits, with a held-out marker. Send that projection to the INT-061 runtime workspace. The scorer reads verified task and answer artifacts and gets the existing INT-054 scorer dataset interface. Keep the dataset handle, manifest and scorer object in the trusted evaluator process. The host should expose only the projected task file to the model process through the sandbox workspace. The model receives no answer store path or answer digest.

An unavailable reader, byte or document digest mismatch, wrong task pin, unapproved manifest, missing authority or unknown task causes a coded refusal. Repackaging with contaminated data is refused by the INT-054 loader.

## Exclude held-out data from downstream uses

- The scored cases of the specialist suites have inputs of their own. A test checks that no indexed file states one of their longer numeric answers.
- The code snapshot and index omit any `heldout/`, `held-out/`, `heldout-eval/` or `eval-answers/` directory, the built-in `tools/intel/bench/` fixtures, the INT-042 replay data in `tools/intel/replay/data/`, and any file named `answer-key.*`. A new evaluation whose answers live elsewhere needs its path added to `HELDOUT_PATHS`. Incremental rebuilds remove entries for newly excluded paths. Retrieval filters those paths and registered chunk references before scoring or embedding, including entries in an older index. Rebuild the retriever when the reference catalog changes to refresh its corpus statistics.
- Context assembly excludes known holdout markers, reserved paths and registered references before checking retrieval rights. Supply `heldoutReferences(manifest, approved_manifest_sha256)` as the `heldout` set to the context or code retriever. The evaluator host may add known imported chunk or blob digests to that set.
- At indexing or training intake, call `gateHeldoutUse(record, purpose, { restricted, rights })` with the held-out references and an INT-023 rights evaluator for ordinary material. A held-out record is denied before a general grant can permit it. For example, `rights: (record, use) => evaluate(ledger, crosswalk, record.ref, use, at)` delegates to the landed rights ledger. This interface is an intake decision for future training workflows.

A JSON file marked `may_index: false` must sit in one of those directories: the index goes by path and does not read the flag. The suite checks every such file in the repository.

The guards identify annotated material, known paths and exact registered identifiers or digests. Rewritten or derived content needs separate inventory and provenance. Literal contamination checks cover task inputs, answer literals and canaries, with the benchmark's documented allowances for closed-set choices. This work verifies sandbox mount planning and scorer request isolation with synthetic fixtures. Live sandbox verification and independent admission are pending.

## Verification

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-heldout-datasets.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-context.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-bench.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-retrieval.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-code-index.mjs
```
