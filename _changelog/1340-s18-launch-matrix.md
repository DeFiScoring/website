## Unreleased — Launch matrix: independent check of the release rows (#1340)

Verification only. Nothing is released or approved (#873).

- A new check confirms that the launch decision matrix has its own row for
  every product and channel the launch plan names, one per news permission,
  each with its purpose, evidence, accountable role, blocker, review date,
  feature flag and rollback, and that no row is approved without the owner.
- It also records what the matrix does not yet cover: the existing AI
  explanation and chat routes, Stripe subscription billing, and test
  evidence that no automated run executes.
