# Qualification register

**Nothing is qualified.** No model is approved, downloaded or evaluated, and no specialist has been independently admitted. This register says what each local-intelligence capability may be used for today, and what stops it going further. It grants nothing: the enforced contract is `tools/intel/contracts/qualification.v1.json`, which is provisional and refuses every promotion.

As of 2026-12-23, against `main` at `266da9dd` plus the change that adds this file. The machine-readable copy is `tools/intel/contracts/qualification-register.v1.json`, and `test/intel-qualification.mjs` checks that the two agree and that neither claims a qualification.

## Permitted use and limits

Every row is implemented and tested with synthetic data, offline. None may read customer data, act in production, merge, or approve its own work.

| Capability | Permitted now | Limits | Still needed |
|---|---|---|---|
| INT-049 Local model runtime contract ([#1117](https://github.com/DeFiScoring/website/issues/1117)) | Offline, with mock runtimes | No adapter for a real runtime exists. Remote providers are refused without an owner approval record. | `independent_admission`, `runner_registration`, `runtime_fixes_1325`, `remote_provider_policy` |
| INT-050 Hardware discovery and memory budget ([#1118](https://github.com/DeFiScoring/website/issues/1118)) | Offline advice on a memory budget | Budget numbers are provisional. No Apple Silicon host has been measured; its profiles are synthetic. | `independent_admission`, `runner_registration`, `hardware_policy` |
| INT-051 Model registry and licence qualification ([#1119](https://github.com/DeFiScoring/website/issues/1119)) | Offline record keeping | The registry holds no real model. It verifies files that are already present and never downloads. | `independent_admission`, `runner_registration`, `licence_policy`, `model_selection` |
| INT-053 Routing and inference resource budgets ([#1121](https://github.com/DeFiScoring/website/issues/1121)) | Offline, with mock runtimes | Exercised with mock runtimes only. | `independent_admission`, `runner_registration` |
| INT-054 Project benchmark harness ([#1122](https://github.com/DeFiScoring/website/issues/1122)) | Offline harness checks | Every recorded run is a mock and carries not_capability_evidence. | `independent_admission`, `runner_registration`, `model_selection`, `held_out_tasks` |
| INT-055 Repository comprehension specialist ([#1123](https://github.com/DeFiScoring/website/issues/1123)) | Offline cited answers, for a person to review | Direct JavaScript imports, symbol definitions and component imports only. No admitted release of repository facts exists; tests admit the facts themselves. Its check on this repository was written with the code and is not independent. | `independent_admission`, `runner_registration`, `admitted_release` |
| INT-056 Financial mathematics and risk specialist ([#1124](https://github.com/DeFiScoring/website/issues/1124)) | Offline calculation on synthetic inputs | Four operations; every other method is refused. No output is a published rating or a decision. | `independent_admission`, `runner_registration`, `admitted_release` |
| INT-058 Testing and verification specialist ([#1126](https://github.com/DeFiScoring/website/issues/1126)) | Offline candidate tests, for a person to review | Two rule kinds on synthetic specifications. It compares observations the caller supplies and runs nothing. | `independent_admission`, `runner_registration` |
| INT-059 Secure coding specialist ([#1127](https://github.com/DeFiScoring/website/issues/1127)) | Offline review of a declared synthetic configuration | It reviews declared configuration and does not read source code. It does not find vulnerabilities in running systems. | `independent_admission`, `runner_registration` |
| INT-061 Isolated local execution ([#1129](https://github.com/DeFiScoring/website/issues/1129)) | One local command at a time, with no network | Only the linux-namespaces backend passes every canary; docker passes 36 of 38 and podman was never run, so both are refused by default. Where no backend is usable, runs are refused. | `independent_admission`, `runner_registration` |
| INT-064 Capability scoring and qualification gates ([#1132](https://github.com/DeFiScoring/website/issues/1132)) | Offline assessment; no promotion | The enforced contract is provisional, so every promotion is refused. Its levels do not match the owner's tracker. | `independent_admission`, `runner_registration`, `level_reconciliation`, `evidence_label` |
| INT-065 Human-approved pull request submission ([#1133](https://github.com/DeFiScoring/website/issues/1133)) | A mock GitHub only | No real GitHub transport exists. It has no merge operation. | `independent_admission`, `runner_registration`, `submission_identity` |
| INT-066 Mandatory negative tests ([#1134](https://github.com/DeFiScoring/website/issues/1134)) | Offline assurance | Covers deterministic components, not a model. The four sandbox tests are not_run where no backend is usable. | `independent_admission`, `runner_registration` |
| INT-067 Longitudinal evaluation ([#1135](https://github.com/DeFiScoring/website/issues/1135)) | Offline descriptive reports | Synthetic and mock runs are never qualifying. No measured series exists. | `independent_admission`, `runner_registration`, `evidence_label`, `held_out_tasks` |
| INT-068 Research-gap discovery ([#1136](https://github.com/DeFiScoring/website/issues/1136)) | Offline descriptive reports | Finds gaps only in the reports and knowledge it is given. | `independent_admission`, `runner_registration` |
| INT-069 Curriculum and difficulty progression ([#1137](https://github.com/DeFiScoring/website/issues/1137)) | Offline plans only | It selects tasks and trains nothing. | `independent_admission`, `runner_registration`, `held_out_tasks` |

## Blockers

| Blocker | Who | What is needed | Next step |
|---|---|---|---|
| `independent_admission` | a reviewer who did not write or run the work | A recorded admission of each capability | Review the capability against its issue and record the decision there |
| `runner_registration` | Session 03, through issue #200 | Runner lines for the deferred intelligence suites | Register the suites, so that they run in CI instead of on request |
| `runtime_fixes_1325` | the maintainers of pull request #1325 | Its runtime corrections on main | Resolve the test/manifest.json conflict and merge; the owner decides |
| `remote_provider_policy` | the owner | Whether any remote provider may ever be approved | State the policy; until then remote providers stay refused |
| `hardware_policy` | the owner | The memory reserve and budget numbers | Confirm or change the provisional numbers in hardware.v1.json |
| `licence_policy` | the owner | The list of acceptable model licences | Approve the permissive list and decide non-permissive licences one by one |
| `model_selection` | the owner | At least one model and revision approved for local evaluation | Name an exact revision and licence; nothing is downloaded before that |
| `held_out_tasks` | an evaluator independent of the operator | A registered held-out task set large enough for each gate | Write and seal the tasks through INT-062 |
| `admitted_release` | the admission reviewers (INT-025) and release owner (INT-027) | A signed release that contains admitted records | Admit a first set of repository facts and publish a release |
| `level_reconciliation` | the owner | One set of L0 to L5 levels and gates | Decide the open points in docs/intel/qualification-targets.md, then replace the provisional contract |
| `evidence_label` | the owner | One name for measured evidence | INT-067 writes measured and INT-064 accepts measured-local; choose one when the contract is replaced |
| `submission_identity` | the owner | A pr-submitter identity, approver public keys, branch protection and a least-privilege token | Create them outside the repository; never commit a key or a token |

## Evidence

Run offline on 2026-12-23, on Node 22.24, by the session that made the change. The tree was `main` at `89ee1cf5` with pull requests #1414, #1418, #1367 and #1413 merged in.

| Capability | Suite | Passed |
|---|---|---|
| INT-049 | `test/intel-runtime.mjs` | 149/149 |
| INT-050 | `test/intel-hardware.mjs` | 96/96 |
| INT-051 | `test/intel-model-registry.mjs` | 138/138 |
| INT-053 | `test/intel-routing.mjs` | 99/99 |
| INT-054 | `test/intel-bench.mjs` | 145/145 |
| INT-055 | `test/intel-repository-comprehension.mjs` | 47/47 |
| INT-056 | `test/intel-financial-risk-specialist.mjs` | 42/42 |
| INT-058 | `test/intel-testing-verification-specialist.mjs` | 52/52 |
| INT-059 | `test/intel-secure-coding-specialist.mjs` | 48/48 |
| INT-061 | `test/intel-sandbox.mjs` | 296/296 |
| INT-064 | `test/intel-qualification.mjs` | 94/94 |
| INT-065 | `test/intel-pr-submit.mjs` | 105/105 |
| INT-066 | `test/intel-negative-suite.mjs` | 33/33 |
| INT-067 | `test/intel-longitudinal-eval.mjs` | 88/88 |
| INT-068 | `test/intel-research-gaps.mjs` | 63/63 |
| INT-069 | `test/intel-curriculum.mjs` | 75/75 |

The mandatory negative suite ran all 21 tests on that tree: 21 passed, 0 failed, 0 not run, with the `linux-namespaces` backend as root in one container ([details](./negative-tests.md)).

Every other intelligence suite passes on that tree too. On `main` alone, `intel-model-validation` (289/293) and `intel-negative-knowledge` (95/100) fail; pull request #1418 fixes both.

These counts show that code behaves as its tests describe. They are not capability scores, and none of them can be used as gate evidence.

## Next evaluation cycle

1. Independent review of the pull request that adds this register.
2. Owner decisions: level_reconciliation, evidence_label, licence_policy, hardware_policy, model_selection.
3. First admitted release of repository facts, then an independent evaluation of the comprehension specialist.
4. A registered held-out task set, then the first measured run of an approved model in the sandbox.
5. Rerun the negative suite and this register on the merged commit.
