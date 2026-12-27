# Local engineering intelligence: checkpoint for 35 issues, INT-B

Session `DFS-20261227-INT-B`. Base: `main` @ `79c4a56f`. [Claim](https://github.com/DeFiScoring/website/issues/200#issuecomment-8117640749).

**Result.** All 35 issues were checked against `main`. The local parts that were missing are written and sit in five draft pull requests. Seven issues already met their criterion on `main` (#1099, #1101, #1113, #1120, #1129, #1134, #1137) and got tests, notes or small additions only. **No issue can close yet:** each needs a reviewer who did not write the work, and most also need real data or an owner decision. Nothing is admitted, qualified, promoted, trained or deployed. No model was downloaded or run.

## Pull requests

| Pull request | Issues | Head |
|---|---|---|
| [#1835](https://github.com/DeFiScoring/website/pull/1835) repository search | #1099 to #1104 | `9befc9436` |
| [#1841](https://github.com/DeFiScoring/website/pull/1841) repair history | #1106 to #1110 | `8d42e35a8` |
| [#1842](https://github.com/DeFiScoring/website/pull/1842) qualification and improvement | #1132 to #1140 | `1f634893a` |
| [#1844](https://github.com/DeFiScoring/website/pull/1844) financial mathematics | #1111 to #1116, #1124 | `de537c5e4` |
| [#1845](https://github.com/DeFiScoring/website/pull/1845) model runtime | #1117 to #1123, #1129 | `d0d1cfb5d` |

The five merge onto `main` in this order without a conflict. They do not depend on each other.

## Tests of everything together

- **Full suite:** the five branches merged on `main` @ `79c4a56f`, every suite of the runner and every intelligence suite: 651 of 652 pass. The four last commits, which change test helpers only, came after this run.
- **The one failure is on `main` too.** `revoked-reads` fails there with the same five checks. [#1815](https://github.com/DeFiScoring/website/pull/1815) changes that test, and with it 165 of 165 pass. It has to merge first, or every open pull request stays red.
- **With the other open intelligence pull requests** (#1819, #1830, #1839, #1843) and #1815 merged in: 94 of 95 suites pass. #1830 makes admission ask whether cited evidence is on record. Seven suites here failed on that, and the last commits adapt them. They pass with it and without it, so the order of merging is free.
- **The other failure belongs to #1843.** `intel-local-sync`, "a changed object: refused", fails in about one of three runs on #1843 alone. The test changes the first object of the manifest. In 8 of 24 runs that was an object the client already held, so it was never downloaded. In the other 16 it was refused, as it should be. The test has to choose an object that is not held yet. The sync code is not at fault.

## Decisions for the owner

The code refuses until each one is made. None is guessed.

| Id | Question | Blocks |
|---|---|---|
| Q1 | Who counts as an independent reviewer: only a person, or also a separate agent session? ([#547](https://github.com/DeFiScoring/website/issues/547), row 3) | All 35 |
| Q2 | Which role may review a lesson? | #1138 |
| Q3 | Which label is evidence for a gate: `measured`, or only `measured-local`? The two contracts differ. | #1132, #1135, #1140 |
| Q4 | How many cases does each qualification target need at least? | #1132 |
| Q5 | May one rights record cover the whole repository? The code asks for one per file. | #1099, #1104 |
| Q6 | May a model with reviewed rights be run for evaluation before it is qualified? Until then no model can be qualified. | #1119, #1122 |
| Q7 | Which role may review facts about the repository? | #1123 |
| Q8 | Are the interface contracts the only source of requirements, or will the `Requirements Intelligence` tab be filled in? | #1102 |
| Q9 | Which licences are accepted, and which exact model revision comes first? | #1119, #1122, #1139 |
| Q10 | Which memory reserves apply on the real hardware? | #1118 |
| Q11 | Who approves a benchmark run, and where is that recorded? | #1122 |
| Q12 | Which identity and credential submits an approved pull request? | #1133 |
| Q13 | Which key signs releases and validation reports? | #1104, #1116 |
| Q14 | Are the two Docker differences of the sandbox acceptable? | #1129 |

## The issues

Every row also needs Q1 and the independent review. "Synthetic" means that only made-up inputs were used.

| Issue | State of the code | Evidence | What is still missing |
|---|---|---|---|
| #1099 | Met on `main`; the index now records its scope | `intel-repo-index` 64/64; 4,457 files re-read from git, no digest wrong | A reviewer's decision on the `worker/lib/webhook.js` waiver; Q5 |
| #1100 | The regular-expression stand-in is gone; SQL objects and page layouts added | `intel-code-graph` 53/53 | Review only. There is no call graph, by design |
| #1101 | Met on `main` | `intel-api-surface` 101/101 | Review only |
| #1102 | A stored index with too small a scope is rebuilt | `intel-test-map` 50/50 | Q8; ids from INT-031 on in `interfaces.v1.json` |
| #1103 | Two defects fixed | `intel-code-index` 85/85; an update across 200 commits equals a clean build | Review only |
| #1104 | Connected to the rights ledger and to signed, admitted records | `intel-retrieval` 69/69, synthetic | Rights records; a first real release; an embedder that is learned |
| #1106 | Failures that share a bare text cannot get a confirmed cause | `intel-root-causes` 126/126, synthetic | A real failure from `main`, with a proposer and a confirmer who differ |
| #1107 | Patterns can now be admitted | `intel-repair-patterns` 105/105, synthetic | A real pattern and its admission |
| #1108 | A stale record corrected | `intel-regression-fixtures` 91/91; the quota defect replays, 40 admitted before and 20 after | One fixture needs an external service and stays `pending` |
| #1109 | Rejected solutions reach admission; two defects fixed | `intel-negative-knowledge` 111/111 | A reviewer for the three committed records; a runner line |
| #1110 | A repair is offered only where it applies | `intel-repair-replay` 78/78, `intel-failure-dossier` 103/103, synthetic | Admitted patterns; a better measure of relevance than file overlap |
| #1111 | Normal density corrected | `intel-finmath` 192/192; error 5.6e-14 before, 4e-16 after | Methodology review |
| #1112 | Vector file for other languages | `intel-numref` 51/51; 22,817 results equal in Python | Methodology review |
| #1113 | Met on `main`; boundary tests added | `intel-chainacct` 197/197, synthetic | Real chain state, admitted (#1093) |
| #1114 | Uses the real modules | `intel-financial-invariants` 244/244 | A person compares the health-factor and rounding rules with the protocol sources |
| #1115 | Names the real arithmetic; no value changed | `intel-stress-benchmarks` 238/238, synthetic | Methodology review of the clearing and fire-sale rules |
| #1116 | Evidence can come from a real run | `intel-model-validation` 365/365, synthetic | Evidence review; an admitted dataset and model; Q13 |
| #1117 | One joined path, with a record of each run | `intel-runtime` 149/149, mock provider | A real local model server, which needs authorization |
| #1118 | Limits on a parent control group are found | `intel-hardware` 105/105, and a live probe | Apple Silicon and a GPU; Q10 |
| #1119 | The deadlock is an explicit switch, off | `intel-model-registry` 143/143 | Q6, Q9 |
| #1120 | Met on `main`; edge tests added | `intel-context` 173/173, synthetic | Admitted records |
| #1121 | Connected to the registry and the runtime | `intel-routing` 153/153, mock provider | Reviewed capability grants; none exist |
| #1122 | A result can become evidence; mock runs stay synthetic | `intel-bench` 157/157, mock provider | Q6, Q9, Q11; a held-out set that is not synthetic (INT-062) |
| #1123 | Facts survive a signed release | `intel-repository-comprehension` 56/56, synthetic | Q7 |
| #1124 | Tested with the real gate | `intel-financial-risk-specialist` 42/42, synthetic | A signed validation report of a real model |
| #1129 | Met on Linux namespaces | `intel-sandbox` 319/319; 38 of 38 live checks | Q14; Podman. Memory is limited for each process, not for the sandbox |
| #1132 | A level without a mandatory gate cannot qualify | `intel-qualification` 110, `intel-qualification-targets` 45, synthetic | Q3, Q4; real measurements |
| #1133 | A token with too many permissions is refused | `intel-pr-submit` 129, no GitHub call | Q12 |
| #1134 | Met on `main` | `intel-negative-suite` 33; 21 of 21 mandatory tests | Contamination is found by digest or path. A reworded copy is missed |
| #1135 | One formula for the interval | `intel-longitudinal-eval` 108, synthetic | Real runs; Q3 |
| #1136 | Reads the real logs | `intel-research-gaps` 80, synthetic | Real logs; priority weights |
| #1137 | Met on `main` | `intel-curriculum` 85, synthetic | Real mastery reports |
| #1138 | Admitted lessons can enter, and a revocation reaches them | `intel-experience-consolidation` 99, synthetic | Q2 |
| #1139 | Frozen baselines, estimate and eight stop conditions | `intel-experiment-protocol` 128. The pilot stays `proposed`, budget zero | Q9; frozen baselines; an approval; a protocol review |
| #1140 | A caller's own contract gives a rehearsal only | `intel-promotion` 123, `intel-promotion-evidence` 59, `intel-improvement-cycle` 78, synthetic | An accepted contract; Q3; measured evidence |

## Changes in files with another owner

For the integrator (`DFS-20261226-INT`):

1. A runner line for `intel-negative-knowledge`. It is the only intelligence suite still `deferred`.
2. `interfaces.v1.json`: ids from INT-031 on. `test/intel-test-map.mjs` expects 30 and changes with it.
3. `admission.mjs`, `IDENT`: names such as `example[bot]` are refused, so a repair written by a bot account cannot be submitted.
4. `sync-client.mjs`, `contextGeneration()`: carry `repository` and the `fact_*` fields. It saves one read for each hit.
5. After Q2 and Q7: `reviewer-authz.v1.json` gets the kinds and roles.

## Interfaces for `DeFiScoring/model`

Nothing was written there. Pin each file by commit and SHA-256, and copy no code in either direction.

| Interface | Source here | Use there |
|---|---|---|
| `intel.retrieval.v1` | one JSON line of `tools/intel/code/cli.mjs search` | Pin `basis.index_sha256` and `release.manifest_sha256` |
| `intel.finmath-vectors/1` | `test/fixtures/intel/finmath/vectors.v1.json`, `c7b08b323d87c31b93f7fe2a9e628973349853ea0f871e2e62387c22a9b1d8e6` | Python `native/python/eval/dsi_eval/finance`; Rust `dsi-risk` |
| Stress cases | `tools/intel/finance/stress-benchmarks.v1.json`, `728f1f24c8f2ebd3d4500c72669e2bf67d5b68c2c4e93a8db61864f674d79971` | The same evaluators |
| `intel.experiment-protocol/1` | `digest` of the protocol, pins from `trainingSet()` | A training host returns the progress object that `stopCheck()` documents |
| `intel.bench` result record | `evaluationEvidence()` in `tools/intel/lib/bench.js` | An evaluator supplies the record; both digests are checked |

- Its `compat/website.lock.json` pins website commit `d740b725`. Refresh it after these pull requests merge, not before.
- Neither the Python nor the Rust code was run against the vectors.
- It has no expected credit loss, default horizon, Vasicek, parametric value at risk or uniform-price fire sale.

## How to continue

1. Merge #1815. Then get the five pull requests to a green `CI verdict` on their current heads, and mark them ready.
2. After they merge, run the intelligence suites again on `main`, and post the result on each issue.
3. Take the answers to Q1 to Q14, and set only the switches they name.
4. Close an issue only when its row has nothing left in the last column and its review is recorded.
