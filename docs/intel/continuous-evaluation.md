# Continuous evaluation and curriculum (Epic 12)

**Status: provisional.** Session `DFS-20261219-INT-S23`, audited at `main` `681edb54`.

These are pure libraries under `tools/intel/eval/`. Each has a generated contract under `tools/intel/contracts/` and a standalone offline suite on synthetic fixtures. No model is acquired, run or trained, and nothing is provisioned, deployed or released.

```mermaid
flowchart LR
  Q[INT-062 held-out datasets<br/>declared interface] --> L
  L[INT-067 longitudinal evaluation<br/>cohorts · paired comparison · drift] --> G[INT-068 research gaps]
  L --> C[INT-069 curriculum]
  G --> C
  L -. reports, not qualification .-> P[INT-064 qualification gates]
```

| Stage | Issue | Module | Contract | Tests |
|---|---|---|---|---|
| Longitudinal evaluation | INT-067, #1135 | `tools/intel/eval/longitudinal.mjs`, CLI `longitudinal-cli.mjs` | `longitudinal-eval.v1.json` (`intel.longitudinal-eval.v1`) | `test/intel-longitudinal-eval.mjs` |
| Research gaps | INT-068, #1136 | `tools/intel/eval/gaps.mjs`, `skills.mjs`, CLI `gaps-cli.mjs` | `research-gaps.v1.json` (`intel.research-gaps.v1`) | `test/intel-research-gaps.mjs` |
| Curriculum | INT-069, #1137 | `tools/intel/eval/curriculum.mjs`, CLI `curriculum-cli.mjs` | `curriculum.v1.json` (`intel.curriculum.v1`) | `test/intel-curriculum.mjs` |

Dependencies, all on main:
- INT-062 (#1130), held-out datasets. Cohorts still carry their own `split` per task.
- INT-064 (#1132), qualification. Reports here never qualify anything; they are inputs to it. The Wilson interval is INT-064's `wilson()`.
- INT-066 (#1134), negative tests.
- INT-022, INT-023 and INT-025 (#1090, #1091, #1093). `gapKnowledge()` in `tools/intel/experience/knowledge-adapter.mjs` reads the real logs. It returns the knowledge items and `resolveSource` for `discover()`, with the current revision of each source.

**Open decision: two labels for measured results.** Runs here say `measured`. INT-064's gates accept only `measured-local`, so no result crosses over unnoticed. The owner has to say which label is evidence for a gate, and what a run must show to carry it.

## INT-067: longitudinal model and specialist evaluation

### Records

| Record | Fields | Digest |
|---|---|---|
| Cohort `intel.eval-cohort/1` | `cohort` (name), `version`, `tasks[{ task, digest, skill, split }]` | SHA-256 over canonical JSON, tasks sorted by id |
| Run `intel.eval-run/1` | `run`, `subject{ kind: model \| specialist, id, version }`, `cohort{ cohort, version, digest }`, `operator`, `evaluator`, `source_kind: measured \| synthetic \| mock`, `started_at`, `results[{ task, digest, outcome: pass \| fail \| error \| skipped }]` | the same, results sorted by task |

The `digest` of a task names its content. A task whose content changes keeps its id but gets a new digest.

### Interface

```js
import { sealCohort, sealRun, compare, reproduce, series } from "tools/intel/eval/longitudinal.mjs";
compare(baselineRun, candidateRun, { cohorts: Map<digest, cohort>, alpha?, min_pairs?, max_excluded_share? })
// → { ok: true, report } | { ok: false, code, which }
reproduce(report, baselineRun, candidateRun, { cohorts })   // → { ok, code }
series(runs, { cohorts })   // each run vs the previous and vs the first
```

CLI: `node tools/intel/eval/longitudinal-cli.mjs compare <baseline> <candidate> <cohort> [<cohort>]` and `--write-contract`.

### How a report separates a changed cohort from an improvement

1. **Cohort change.** Tasks are matched by id and digest:
   - `added` and `removed` tasks are listed;
   - `changed` lists tasks with the same id but a new digest, split or skill;
   - `common` counts the tasks left.
   Only common tasks are compared. A pure version bump with identical tasks is not a change.
2. **Paired comparison.** Each common task's outcome is compared before and after. A task counts as fixed (fail → pass) or broken (pass → fail). Error and skipped outcomes are excluded from the pairs, and a warning (`exclusions_high`) is raised when more than 10% are excluded. Another (`heldout_tasks_dropped`) is raised when more than 10% of the baseline's held-out tasks were removed from the cohort or changed: taking out the tasks that broke would otherwise turn a regression into an improvement. A lost pass is a task the baseline passed that can no longer be compared: it errored, was skipped, or was removed or reworded. An improvement must still hold when every lost pass is counted as broken; if it does not, the verdict is not `improved` and `passes_lost` is raised, and a pass that turned into an error or a skip counts as broken when looking for a regression. Promotion refuses a report with `exclusions_high` or `heldout_tasks_dropped`. Each run's pass rate has a Wilson 95% interval. The verdict uses an exact two-sided sign test on fixed versus broken, at `alpha` 0.05, with at least 30 pairs.
3. **Held-out only.** The verdict comes from the held-out split. A gain on training tasks is reported but never shown as improvement, since those tasks may have been seen.
4. **Kind.** If the subject version differs, the comparison is `improvement` (`improved`, `regressed` or `no_significant_change`). If the version is the same, it is `drift` (`drift_detected` or `stable`): a change then means non-determinism or an environment change, not progress.
5. **Naive rates.** Each run's pass rate uses its scored tasks. The comparison is marked comparable only when the cohorts are equivalent and both runs scored the same task IDs. A skipped or errored task can change the scored group even when the nominal cohort and the number scored are identical. The displayed difference is rounded once from the underlying pass counts.
6. **Per skill.** Held-out results are broken down by skill and marked `exploratory`, because the p-values are not corrected for multiple comparisons.

**Reproducible.** A report is deterministic and carries a digest. `reproduce` re-derives it and reports `report_edited`, `report_mismatch` or `report_method_changed`.

**Qualifying.** `qualifying` is true only when both runs are `measured`; synthetic or mock runs give the reasons in `not_qualifying_reasons`. Qualification itself is INT-064's decision.

### Rejected input

A run is rejected when:
- its digest is wrong;
- it does not match its cohort;
- a result is missing, duplicated, outside the cohort or for different task content;
- the evaluator is the operator or the subject (compared case-insensitively);
- `started_at` is not a real UTC timestamp (`2026-11-31T00:00:00Z`, a date without a zone and `Dec 10 2026` are all refused).

A comparison is refused when both runs are the same run (`same_run`), or when the candidate started before its baseline (`run_order`), because the direction of the change would be wrong.

A cohort is rejected when it has an edited digest, a duplicate task, the same content under two ids (`cohort_duplicate_content`, which would inflate the number of pairs or leak training content into the held-out split) or an unknown split. Two different cohorts with the same name and version give `version_not_bumped`. Runs of different subjects are refused.

### Failure modes and limitations

- **Statistics.** The sign test ignores ties, so tasks that pass both times or fail both times add no power. With few discordant tasks, real changes read as `no_significant_change`. That is conservative by design.
- **Task identity.** It rests on the task digest the cohort declares. This module cannot detect two different digests for the same content.
- **Authenticity.** Evaluator, operator and source kind are declared by the run. Their authenticity belongs to INT-004 service identities and INT-012 provenance.
- **Series.** Runs are ordered by their UTC start instants, with ties ordered by run ID and digest. Each step is a separate test, with no correction for repeated looks.
- **Held-out data.** The evaluation still consumes cohort-declared split labels. Integration with the landed INT-062 dataset registry is pending.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-longitudinal-eval.mjs
```

The suite makes 88 checks on synthetic cohorts (80 held-out tasks over two skills plus 40 training tasks in the core cohort). It covers:
- reference values for the Wilson interval and the exact sign test;
- improvement, regression, no change and drift;
- a changed cohort with a large naive gain and no real gain, and the same change with a real gain;
- changed task content;
- training-only gains;
- small samples, exclusions, changes in scored task membership and non-qualifying sources;
- every rejection;
- reproducibility and tampering;
- series ordering across different timestamp precisions, the contract drift check and the CLI.

I ran the suite against 22 hand-made mutants of the module; every one was caught.

## INT-068: automatic research-gap discovery

### Skill registry (shared with INT-069)

`tools/intel/eval/skills.mjs` defines the registry: `intel.skill-registry/1 { skills: [{ skill, risk: high | medium | low, prerequisites }], digest }`.
- **Prerequisites** form a DAG over registered skills. A cycle, a self-prerequisite, an unknown prerequisite, a duplicate skill or an edited digest is rejected.
- **Helpers:** `topoOrder`, `dependents` (transitive) and `prerequisitesOf` (transitive).

### Interface

```js
import { discover, checkCitations } from "tools/intel/eval/gaps.mjs";
discover({ registry, reports, knowledge, now, resolveSource?, target?, min_n?, max_age_days? })
// → { ok: true, result: { gaps, warnings, inputs, options, digest } } | { ok: false, code }
checkCitations(result, { reports, knowledge, resolveSource? })   // → { ok, problems }
```

CLI: `node tools/intel/eval/gaps-cli.mjs discover <input.json>`. The command line has no source resolver, so source staleness is not claimed there. `--write-contract` regenerates the contract.

### Gap kinds and evidence

| Kind | Derived from | Evidence cited |
|---|---|---|
| `regressed_skill` | the latest INT-067 improvement report per subject, and the latest re-run of that same version: the per-skill held-out verdict `regressed`, or a re-run that lost significantly more than it gained (exploratory, as INT-067 marks it) | report digest, path, fixed and broken counts, broken tasks, p |
| `failing_skill` | the newest of those reports: the Wilson **upper** bound of the candidate's pass rate over all its held-out tasks is below `target` (0.8), with at least `min_n` (20) scored tasks | report digest, path, k, n, interval |
| `unmeasured_skill` | a registered skill with fewer than `min_n` scored held-out tasks in that report, or with more than 10% of its tasks left out as errors or skipped | an absence: report digest, path, pairs found, tasks left out |
| `missing_evidence` | a registered skill with no **admitted** knowledge item. Candidates awaiting admission are counted but do not count as evidence | an absence: knowledge-set digest, admitted found 0, awaiting found |
| `stale_knowledge` | an admitted item that was never verified, is older than `max_age_days` (90), has a newer source revision, or has a source that resolves `pending` or `unknown` | item id, verified time, revision, source status, current revision |

**Priority** = risk weight (3, 2, 1) × (1 + transitive dependents) × kind weight (regressed 4, failing 3, missing evidence 2, stale 1, unmeasured 1). Ties are broken by kind, skill, subject and id. Each gap is `proposed`, with a deterministic `gap_` id.

**No fabricated evidence.**
- A gap cites only input objects, copies their values, and states an absence as the query that found nothing.
- Only qualifying reports are read. A synthetic or mock report is listed as a `report_not_qualifying` warning, so a later one cannot hide a measured regression. Both runs must be `measured`; the label on the report alone is not enough.
- A report made with weaker settings than the default method (a smaller `alpha`, more pairs required or a larger share of exclusions allowed) is listed as `report_method_weaker`, and its verdict is not read.
- The latest improvement report and the latest re-run of the same version are read separately, so a stable re-run cannot hide the regression before it. A re-run that got significantly worse is a regression, until a later version has been measured.
- A report from before these totals existed is listed as `report_outdated`. Compare its runs again to replace it. Mastery refuses it with the same code.
- Rates use all held-out tasks of the candidate (`heldout_totals`), including those added since the baseline.
- `checkCitations` verifies one citation per gap against the input objects and the criteria recorded in the discovery result. For report evidence it checks the skill, subject and copied values. For absences it checks both the counts and the declared minimum. For knowledge evidence it rechecks the staleness reasons, using the same resolver when discovery used source resolution.
- A sample too small or too uncertain to show failure produces no `failing_skill` gap. It produces `unmeasured_skill` instead, or nothing.

**Inputs that contribute nothing** are listed under `warnings` instead:
- a report whose digest does not match its content;
- a malformed knowledge item;
- a reported skill that is not in the registry.

### Failure modes and limitations

- **Per-skill signals are exploratory.** No multiple-comparison correction is applied; they are inputs for a person to prioritise, not findings.
- **Latest report only.** Candidate timestamps are compared by UTC instant, then by report digest for matching instants. An earlier regression can disappear when a later report shows a recovery.
- **Staleness.** It depends on caller-declared `verified_at` and revisions and on the injected resolver. `gapKnowledge()` supplies all three from the real logs. Without a resolver, only verification time is checked.
- **Priority weights** are provisional and need the owner's calibration.
- **Absence is relative.** "Missing evidence" means missing from the knowledge set given; it does not mean the knowledge does not exist anywhere.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-research-gaps.mjs
```

The suite makes 63 checks, including independent cases for mixed timestamp precision, dotted skill IDs, deterministic priority ties, and citations that misstate the input threshold, absence count or source revision.

**Fixtures:** five skills with prerequisites, an INT-067 report over 120 held-out tasks, and seven knowledge items.

**Planted gaps.** Exactly the eight planted gaps are found, in priority order:
- caching: regressed, failing and missing evidence;
- queries: failing;
- docs: unmeasured, and stale because its source is ambiguous;
- parsing: stale because its source was superseded, and stale by age.

**What the suite checks:**
- every citation resolves, and tampered citations are caught;
- a clean control finds no gaps;
- uncertain samples (22/30, or only 10 tasks) produce no failing gap;
- tampered reports and malformed items contribute nothing;
- results are deterministic;
- the registry rules hold;
- the contract matches and the CLI works.

I ran the suite against 20 hand-made mutants of `gaps.mjs` and `skills.mjs`; every one was caught.

## INT-069: curriculum and task-difficulty progression

### Interface

```js
import { masteryFrom, plan } from "tools/intel/eval/curriculum.mjs";
masteryFrom(int067Report, learner, { mastery?, min_n? })   // → { ok, mastery: { skill: { status, k, n, ci, report } } } | { ok: false, code }
plan({ registry, training, heldout, mastery, learner, history?, gaps?, seed?, mastery_target?, min_n?, k?, per_skill?, ... })
// → { ok: true, plan: { skills: [{ skill, state, mastery, level, blocked_by, tasks }], selection, inputs, digest } } | { ok: false, code }
```

CLI: `node tools/intel/eval/curriculum-cli.mjs plan <input.json>`, where the input carries `report` and mastery is derived from it. `--write-contract` regenerates the contract.

### Separate training and held-out cohorts

| Input | Shape | Use |
|---|---|---|
| Training pool | `{ task, digest, skill, difficulty 1..5, answer? }` | the only tasks ever selected |
| Held-out list | `{ digest, skill }` and nothing else | evaluation material: checked for overlap, never selected |
| Mastery | from `masteryFrom()`: held-out counts and a Wilson interval per skill | gates progression |

**No evaluator leakage.**
- A held-out entry that carries any other field, such as an answer or a prompt, is refused (`heldout_answer_exposed`).
- A training task whose digest is on the held-out list is refused (`heldout_overlap`). The selection is re-checked against the list before it is returned.
- Each held-out digest belongs to a single skill. The planner rejects mastery counts that exceed the number of distinct held-out task digests for that skill.
- History may only reference training tasks (`history_unknown_task`).
- **The planner never sees held-out task ids, results or answers.** `masteryFrom` passes on only counts, intervals and the report digest.
- **A report counts toward mastery only when all of these hold:**
  - its digest checks (`report_rejected` otherwise);
  - it is about this learner (`subject_mismatch`);
  - it is `qualifying`, from measured runs (`report_not_qualifying`);
  - both evaluators are independent of the learner and its operator (`evaluator_not_independent`).
- **Training results never count.** INT-067's per-skill comparison covers held-out tasks only, so a skill measured only on training tasks stays unmastered.

### Progression

- **All held-out tasks count,** including those added since the baseline.
- **Errors count.** A task the learner errored on or skipped counts as not passed. Left out, 20 passes and 80 errors would read as 20 of 20.
- **Mastery.** The planner recomputes mastery from the counts using its configured `mastery_target` and `min_n`. A skill is `mastered` when its held-out Wilson **lower** bound is at least the target (default 0.8) and it has the minimum number of tasks (default 20). With enough tasks and a lower bound below the target, it is `failed`. Otherwise it is `unmeasured`.
- **Gate.** A skill opens only when every prerequisite, transitively, is mastered. Otherwise it is `blocked`, with `prerequisite_failed` or `prerequisite_unmeasured` for each unmastered prerequisite, and it gets **no tasks**. A skill already mastered on held-out stays `mastered` even if a prerequisite later fails, because its mastery is measured.
- **Difficulty.**
  - It is replayed from training history per skill, starting at level 1.
  - After 5 attempts at the current level, the level goes up when 4 or more passed (≥ 0.8) and down when 2 or fewer passed (≤ 0.4).
  - Attempts at other levels do not move it.
  - Beyond the pool's top level, nothing is invented: the skill gets no tasks and `available` is 0.
- **Selection.**
  - Open skills are ordered by INT-068 gap priority when gaps are given, then by prerequisite order.
  - Within a level, tasks not yet passed come first, then by a seeded hash. Identical digests are ordered by task ID.
  - The plan is capped at `per_skill` (4) tasks per skill and `k` (10) in total.
  - Plans are deterministic and digest-bound. Inputs are recorded by digest, and the seed is hashed.

### Failure modes and limitations

- **Overlap check.** Only exact digest overlap is detected. Near-duplicate tasks (paraphrases) need a similarity check, which is not built.
- **Declared metadata.** Difficulty is declared by the training pool. The trusted caller can project a verified INT-062 manifest's task digests into the planner's digest-only list using its skill assignments. The planner checks inventory size and overlap. The caller is responsible for using the inventory corresponding to the evaluator's report and for supplying genuine projections from `masteryFrom`. The CLI derives the projection from the supplied report.
- **Mastery is a snapshot** of one report. Re-evaluating and decaying mastery over time is left open.
- **Provisional defaults.** The thresholds, window and caps are provisional and need the owner's calibration.
- **Plans only.** The planner produces plans; it does not run training. Nothing is trained, and no model is acquired.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-curriculum.mjs
```

The suite makes 75 checks on synthetic data: five skills, a 120-task held-out report, and a 60-task training pool over three levels. It covers:
- **Blocking.** Planning is blocked by failed queries. Once queries is mastered, planning opens. An unmeasured prerequisite blocks, and a failed root blocks transitively.
- **Mastery thresholds.** 26/30 is failed, and 10/10 on 10 tasks is unmeasured.
- **Difficulty.** It moves up and down, does not move on mixed or short runs, and ignores replays at easier levels.
- **Leakage guards.** Overlap, exposed answers or prompts, self-evaluation, synthetic, foreign or tampered reports, and held-out ids in history are each refused. No held-out digest or id appears in any plan.
- **Ordering and caps.** Gap-driven ordering, the `k` and per-skill caps, and seed behaviour.
- **Determinism and malformed input.**
- **The contract drift check and the CLI.**

I ran the suite against 20 hand-made mutants; every one was caught.

## The whole cycle, checked (`intel.improvement-cycle.v1`)

The sections above are separate tools. `checkCycle()` in `tools/intel/eval/cycle.mjs` checks that the pieces somebody presents belong together and support the claim "this correction closed that gap". It stops at the first stage that does not hold.

| Stage | Must hold |
|---|---|
| gap | The gap is in an INT-068 result that is derived again here, its citation is true, and the report behind it came from measured runs |
| evaluation | The version with the gap was measured **again after discovery**. No held-out task of that skill was removed or changed |
| correction | An INT-063 receipt passed in the real sandbox, for the patch the new version was built from. The patch author did not verify it, write its checks or evaluate the result |
| measurement | The comparison is recomputed from the runs. The skill improved; the held-out set and every other skill did not regress (`heldout_regressed`, `other_skill_regressed`). No large share of held-out tasks may be missing (`heldout_incomplete`), and every skill that was measured at discovery is measured again (`other_skill_unmeasured`) |
| closure | The INT-068 criterion no longer reports the skill |
| promotion | INT-064 `assess()` and `promote()` are run on the evidence |

**Why a new baseline.** The run that revealed the gap was picked because it was bad. Compared with it, the next run looks better by chance alone. The cycle therefore refuses that run as its baseline (`baseline_is_discovery_run`).

**Outcomes:** `refused`, `gap_open` (better, but the criterion still holds), `gap_closed`, `promotion_rehearsal`, `promotion_eligible`. Only the installed qualification contract can give `promotion_eligible`; a contract the caller brings gives `promotion_rehearsal`. The installed one is provisional, so nothing can reach `promotion_eligible` today.

**The record** cites each piece by digest. Its `admission` is always `candidate`: it admits no knowledge and changes no level. Admission stays with INT-023, and submission of the patch with INT-065.

**Host functions.**
- `revoked(digest)` is asked for each piece. Anything but `false` stops the cycle (Session 09 owns the revocation list).
- `resolveBuild(subject)` says which patch and version a build came from. The module cannot check that answer.

**Limits.**
- Only `regressed_skill` and `failing_skill` gaps can be closed by measurement. Missing or stale knowledge needs an admission.
- A correction is a patch. Replacing a model revision is not covered.
- The measured skill was chosen before the new runs. The "no other skill regressed" check is not corrected for multiple comparisons, so it can refuse a good correction by chance.

```bash
node test/intel-improvement-cycle.mjs
```

60 checks on synthetic runs. Removing any one of 32 guards fails a check, except two that only repeat another guard. The correction in the suite is a real patch to a throwaway repository, verified in the sandbox where user namespaces work. No model or specialist was measured.
