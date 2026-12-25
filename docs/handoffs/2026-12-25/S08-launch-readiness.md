# Session 08 handoff: launch readiness for agents, API, assistants and assurance

Session `DFS-20261225-S08`, 2026-12-25, against `main` at `bab31889`. It continues [the 2026-12-23 handoff](../2026-12-23/S08N-agents-distribution-assurance.md). Synthetic data only. Nothing was deployed or switched on, and no approval is recorded here.

## The packet

| Question | Where |
|---|---|
| What does each of the 49 issues still need? | [Closure register](../../decisions/closure-register.md): 124 of 235 criteria met, up from 108 |
| What must the owner decide? | [Owner packets](../../decisions/owner-packets.md), with a recommendation for each |
| Can a product be released? | [Launch matrix](../../decisions/launch-matrix.md): 15 rows, all pending. No product is ready |
| Which screens were tested, and how? | [Release map](../../validation/ui-release-gate.json) and [route sweep](../../validation/route-coverage/matrix.md). Emulated browsers only |

## Done

- **Closed on evidence:** #862, #863 and #864. The checks are listed on each issue.
- **#806:** the assistant page (DeFiScoring/website#1603, by another session) showed a stored run as an answer even when its total did not add up. DeFiScoring/website#1607 recalculates each run against the portfolio the person allowed it to read, and shows no figure if they differ. It also clears the page when another account signs in.
- **Register:** #1464, #1481 and #1337 are on `main`, so the criteria that waited for them were checked again.

## Pull requests, in the order to merge

| Pull request | What it unlocks |
|---|---|
| DeFiScoring/website#1407 | Closing #740 and #855; makes `claims-register` pass on `main`. It contains the one commit of #1340, which can then be closed |
| DeFiScoring/website#1438 | 24 blocked criteria across the API and assistant issues, and the last landing step of #1025 |
| DeFiScoring/website#1607, then DeFiScoring/website#1603 | The assistant page, off by default |

None adds a migration, so the hold on migrations does not affect them.

## Blocked outside engineering

| Needed | Issues |
|---|---|
| Owner decisions | #528, #539 to #546, #715, #797, #798, #801, #802, #830, #834, #843, #873, #1025 |
| Participants or buyers | #542, #713, #742, #801, #805, #830, #831, #834 |
| A live host, model or deployment | #105, #540, #543, #802, #804, #807, #831, #866, #868, #869 |
| Named independent reviewers | #105, #541, #742, #804, #807, #821, #830, #854, #866, #872 |
| Physical phones or a screen reader | #742, #799, #805, #833, #873 |

## Next for a session

1. After #1407 is on `main`: check #740 and #855 there, close them, and close #1340.
2. After #1438: run the full suite on `main`, then recheck the 24 criteria. #797, #867 and #1025 come closest to closing.
3. Record the eight Pro report checks in the release map (#833, criterion 3).
4. CI runner lines are still missing for `agent-security`, `analysis-studio` and the assistant's browser suite.
5. The parents #105, #546, #713, #715, #834 and #843 stay open.
