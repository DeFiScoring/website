## Unreleased — Changelog notes trial: one file per PR, assembled and checked (#598)

Trial of option A in #598; adoption is the designated owner's decision.

- A PR adds its release note as `_changelog/<issue-or-pr-number>-<slug>.md`
  instead of a section under the title of `CHANGELOG.md`, so two PRs no
  longer conflict there.
- `scripts/changelog.mjs` checks the notes (duplicate number or heading, bad
  name, heading or front matter, empty body, conflict markers, a note that
  repeats or contradicts a `CHANGELOG.md` section, a lost entry against
  `--base`) and assembles them between two marker comments, newest number
  first. Text outside the markers is never changed.
- `test/changelog.mjs`: fixture cases for each failure, shuffled-input
  determinism, byte equality outside the markers, a two-branch Git merge,
  and publication guards for `dist/` and `_site/`.
- Existing `CHANGELOG.md` sections are unchanged.
