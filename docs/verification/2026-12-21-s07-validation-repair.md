# S07 — offline model-validation repair evidence

Session DFS-20261221-S07. Source base: main `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. Scope: the released S28 repair findings in #245, #248, #249 and #251. No production resources, routes, migrations, model state, threshold or real outcome data changed.

## Findings and evidence

The [original S28 report](2026-12-18-s28-validation-oracle.md) and its machine-readable records remain the historical evidence. `s28/evidence-records.json` now also carries the prior observed values, corrected observations and synthetic regression status. The independent oracle's mathematical implementation was not edited.

| Finding | Corrected contract |
| --- | --- |
| F01 | Pre-coverage event is censored and excluded from the missed-event denominator. |
| F02 | Null, non-finite or unavailable price ends a peg-loss run at the last valid sample, never starts one. |
| F03 | Missing or non-finite price is neither a peak nor a trough. |
| F04 | A non-finite depth is not used as a window maximum; a real shock remains detectable. |
| F05 | Attribution depends on archived membership and decision time, not score availability; fixture counts 8 before and after selective abstention. |
| F06 | Missing/non-finite severity is withheld, including malformed silent scores; fixture 480/480 abstentions. |
| F07 | Incomplete outcome horizons are censored, not scored as negatives; 200/200 unresolved fixture rows censored. |
| F08 | Distinct event identities and paired subjects/events govern minimums; both thin fixture cells withheld at the two-event minimum. |
| F09 | Inclusive test windows must be disjoint, including shared endpoints. |
| F10 | Observed and observed-zero deliveries require a value before licence redaction; zero and explicit unavailable gaps remain valid. |

The comparison adapter also caches ranking per guarded view rather than by timestamp alone, preventing reuse across archives at the same date. Method versions change to outcomes 0.1.1-draft, harness 0.1.1 and comparison 0.1.1; historical records are not rewritten. All three methods remain offline. Two S28 definition ambiguities are unchanged: late-warning false-alarm treatment (A01), and the default gap limit (A02).

## Local test evidence

Node v24.24.0; source files and test dependencies retrieved at the pinned base into an isolated subset because a Git clone was not available. All cases are synthetic.

| Command | Result |
| --- | --- |
| node test/outcomes.mjs | 45/45 |
| node test/validation-archive.mjs | 61/61 |
| node test/walk-forward.mjs | 46/46 |
| node test/s28-validation-oracle.mjs | 34/34 |
| node test/validation-baselines.mjs | 38/38 |
| node test/validation-tail-risk.mjs | 47/47 |
| node test/baseline-comparison.mjs | 26/27; 26 functional checks pass, final public-page scan cannot assess the full site in the subset |
| npm test | Not run: full checkout unavailable |

Total observed: 297 passing checks, one environmental scan failure. The unchanged full-repository claims scan must run in CI. No claim of full-suite success or independent human review is made.

## Governance and integration follow-up

The prior S08/S11 work is integrated through merged PRs #670, #929, #930 and #932. Code integration is not proof of real cohort coverage, stored-input independent reconstruction, source licence clearance, model promotion or class readiness. Those issues remain open.

- #527: the S21 handoff records the highest-tier separate-person decision; the proposed lower-tier treatment, accepted legal risk and validation age require explicit owner confirmation. Recommend keeping separate-person validation across tiers until the owner documents a different choice and withholding publication when a validator is unavailable. No approval or policy activation is taken by S07.
- #526: review the materiality rubric and proposed monitoring cutover; derive intervals and limits only from a measured baseline. No cutover initiated.
- #253: select peers, record permitted-use review, two independent raters and publication approval before any real comparison. No real peer results gathered.
- #254: obtain measured production baseline and approved objectives before setting numeric targets; no expansion or production measurement invoked.
- #183/#186: synthetic oracles are not owner or risk-research review, nor evidence of class activation. Retain publication gates.
- #112 remains an epic until all child acceptance criteria and independent reviews clear.

Refs #245, #248, #249, #251. No issue should be closed based on these synthetic results alone.
