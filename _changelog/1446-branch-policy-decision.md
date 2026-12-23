## Unreleased — Branch policy: up-to-date branches stay off (#1446)

- The policy for `main` records the owner's decision that a pull request does not have to be up to date before it merges. This is how GitHub is set today. (#549)
- `scripts/branch-policy.mjs compare` now reports turning that setting on as a difference from the policy. A policy that leaves the choice open, or that requires it, is still reported when the setting is off.
- The release guide says what this accepts, and asks for a trial merge before a batch.
