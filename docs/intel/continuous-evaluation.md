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

Dependencies that are not on main are consumed as declared interfaces:
- INT-062 (#1130), held-out datasets: unclaimed. Cohorts carry a `split` per task until INT-062 defines a registry.
- INT-064 (#1132), qualification: Session 22, not on main. Reports here never qualify anything; they are inputs to it. The Wilson interval uses the same z (1.959964) and formula as INT-064's `wilson()`, pinned by a test, until both can import one helper.
- INT-066 (#1134), negative tests: Session 22.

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
2. **Paired comparison.** Each common task's outcome is compared before and after. A task counts as fixed (fail → pass) or broken (pass → fail). Error and skipped outcomes are excluded from the pairs, and a warning is raised when more than 10% are excluded. Each run's pass rate has a Wilson 95% interval. The verdict uses an exact two-sided sign test on fixed versus broken, at `alpha` 0.05, with at least 30 pairs.
3. **Held-out only.** The verdict comes from the held-out split. A gain on training tasks is reported but never shown as improvement, since those tasks may have been seen.
4. **Kind.** If the subject version differs, the comparison is `improvement` (`improved`, `regressed` or `no_significant_change`). If the version is the same, it is `drift` (`drift_detected` or `stable`): a change then means non-determinism or an environment change, not progress.
5. **Naive rates.** The plain before and after pass rates over each run's own cohort are shown with `comparable: false` and a note whenever the cohort changed.
6. **Per skill.** Held-out results are broken down by skill and marked `exploratory`, because the p-values are not corrected for multiple comparisons.

**Reproducible.** A report is deterministic and carries a digest. `reproduce` re-derives it and reports `report_edited`, `report_mismatch` or `report_method_changed`.

**Qualifying.** `qualifying` is true only when both runs are `measured`; synthetic or mock runs give the reasons in `not_qualifying_reasons`. Qualification itself is INT-064's decision.

### Rejected input

A run is rejected when:
- its digest is wrong;
- it does not match its cohort;
- a result is missing, duplicated, outside the cohort or for different task content;
- the evaluator is the operator or the subject (compared case-insensitively).

A cohort is rejected when it has an edited digest, a duplicate task or an unknown split. Two different cohorts with the same name and version give `version_not_bumped`. Runs of different subjects are refused.

### Failure modes and limitations

- **Statistics.** The sign test ignores ties, so tasks that pass both times or fail both times add no power. With few discordant tasks, real changes read as `no_significant_change`. That is conservative by design.
- **Task identity.** It rests on the task digest the cohort declares. This module cannot detect two different digests for the same content.
- **Authenticity.** Evaluator, operator and source kind are declared by the run. Their authenticity belongs to INT-004 service identities and INT-012 provenance.
- **Series.** Each step is a separate test, with no correction for repeated looks.
- **Held-out data.** There is no held-out registry yet (INT-062). A task's `split` is declared by the cohort.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-longitudinal-eval.mjs
```

The suite makes 70 checks on synthetic cohorts (80 held-out tasks over two skills plus 40 training tasks). It covers:
- reference values for the Wilson interval and the exact sign test;
- improvement, regression, no change and drift;
- a changed cohort with a large naive gain and no real gain, and the same change with a real gain;
- changed task content;
- training-only gains;
- small samples, exclusions and non-qualifying sources;
- every rejection;
- reproducibility and tampering;
- the series, the contract drift check and the CLI.

I ran the suite against 22 hand-made mutants of the module; every one was caught.
