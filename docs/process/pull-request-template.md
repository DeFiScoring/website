<!--
Copy of .github/pull_request_template.md (#237). Everything below this comment
is identical to it; test/identity-hygiene.mjs fails when they differ.
-->

## What changes

<!-- One or two sentences. Link the issue: "Closes #NNN" or "Part of #NNN". -->

## How it was tested

<!-- Suites run, with their pass counts. Name any fixture values you set, and say they are not decisions. -->

## Identity hygiene (#237)

- [ ] People are named by role only ("the designated owner", "the infrastructure operator"), never by name.
- [ ] No real person's email address, wallet address, credential, key, identity reference or internal hostname appears
      in the code, fixtures, docs, commit messages or this description.
- [ ] Synthetic values only: reserved domains, repeated-byte addresses, keys made in the test, `test-` references.
- [ ] `node scripts/identity-hygiene-check.mjs --base origin/main` passes.
- [ ] Owner decisions that are still open are left unset, so the code fails closed. None is guessed.
- [ ] Security-sensitive findings went to private vulnerability reporting, not into this PR.

## Release note and data states

- [ ] Changelog: a release note for this PR is one file, `_changelog/<issue-or-pr-number>-<slug>.md`. There is no shared `CHANGELOG.md`; released history is `docs/changelog/released.md` (#598). I read the notes in the other open PRs for conflicts in meaning.
- [ ] Data states: a number that can be missing says why, with a state from docs/state-vocabulary.md (`window.DefiStatus`), never `0`, `$0` or a score for an input that failed (#138).
