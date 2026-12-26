## Unreleased — A missing time or price block no longer passes as known in the lending pilot (#1604, #790, #794)

- A price that does not say its block is no longer used. Before, it counted as current, also under an age limit, and the health factor was reported as complete.
- In the cohort study, a liquidation with no time was dropped, so the loss disappeared from the result. The outcome is now unresolved, and the loss stays in the upper bound.
- A position with no opening time is excluded with a reason. Before, it was counted as covered.
