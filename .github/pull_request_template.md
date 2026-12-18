<!-- What changed and why; link the issue (Closes #N / Refs #N). -->

- [ ] Changelog: a release note for this PR is one file, `_changelog/<issue-or-pr-number>-<slug>.md`, not a new section in `CHANGELOG.md` (trial, #598; see docs/architecture/integration-evidence.md). I read the notes in the other open PRs for conflicts in meaning.
- [ ] Data states: a number that can be missing says why, with a state from docs/state-vocabulary.md (`window.DefiStatus`), never `0`, `$0` or a score for an input that failed (#138).
