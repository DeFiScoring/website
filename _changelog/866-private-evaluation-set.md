## Unreleased — A private evaluation set can be frozen, and studies with people have one runbook (#866)

- `scripts/validation/heldout-private.mjs` locks a private set of 120 cases outside the
  repository. Two people write the answer key separately, and a third settles the
  differences. It refuses published cases, a folder in a git checkout and a second freeze,
  and it finds any later change. Only digests can be published.
- `docs/validation/people-runs.md` describes each study and review that needs people, in
  order: who, the steps, when it passes, and what the owner has to give.
- No person has taken part in anything, and no model has run.
