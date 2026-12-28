## Unreleased — a reviewer's minimum severity always reaches the published rating (#112, #525)

- A reviewer can set a minimum severity after an incident. The overall rating now never falls below it.
- Before, it could be lost in three ways: the previous band was held for stability, the affected dimension had no data or was unknown to the model, or a weighted average outweighed it.
- No asset class publishes a rating yet, so no public value changes. Stored snapshots reconstruct as before.
