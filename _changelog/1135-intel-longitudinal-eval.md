## Unreleased — Longitudinal evaluation reports (#1135)

- `tools/intel/eval/longitudinal.mjs` compares two evaluation runs of a model or specialist over versioned task cohorts and produces a reproducible, digest-bound report.
- **Only real improvements count.** The verdict is based only on held-out tasks that are present, unchanged, in both cohorts. Added, removed and changed tasks are listed instead. A pass-rate jump caused by a changed cohort is shown as not comparable, never as an improvement.
- **Statistics.** Pass rates come with Wilson 95% intervals. Fixed versus broken tasks are tested with an exact sign test.
- **Drift.** Re-running the same version reports drift, not progress.
- Runs evaluated by their own operator or subject, incomplete runs and edited runs are rejected. Synthetic or mock runs never count as qualifying.
- Fixture-only, offline; nothing runs in CI. Status: provisional.
- Cohorts that repeat the same content, a run compared with itself, and a candidate measured before its baseline are rejected. Impossible dates are rejected too.
- The command-line tools refuse input files that repeat a JSON key.
- A comparison warns when more than a tenth of the held-out tasks were removed or changed, and promotion refuses it.
- A task that passed before and now errors counts as broken, and an improvement must hold with every lost pass counted against it (`passes_lost`).
- The improvement cycle asks for every skill that was measured when the gap was found to be measured again.
