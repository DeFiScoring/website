## Unreleased — Changelog notes trial: one file per PR, assembled and checked (#598)

Option A of #598. Owner decision (2026-12-16): adopt it, list notes in merge order, keep the assembled `CHANGELOG.md` committed. A PR adds its note file only; the committed region is refreshed on `main` with `node scripts/changelog.mjs --write` (full history needed), so PRs never touch it and cannot conflict there.

- A PR adds its release note as `_changelog/<issue-or-pr-number>-<slug>.md`
  instead of a section under the title of `CHANGELOG.md`, so two PRs no
  longer conflict there.
- `scripts/changelog.mjs` checks the notes (duplicate number or heading, bad
  name, heading or front matter, empty body, conflict markers, a note that
  repeats or contradicts a `CHANGELOG.md` section, a lost entry against
  `--base`) and assembles them between two marker comments in merge order:
  most recently landed on the first-parent history first, notes not yet
  landed above them (`--order number` keeps the old rule). A shallow clone
  cannot see landing order and is refused for `--write` and
  `--require-current`. Text outside the markers is never changed.
- `test/changelog.mjs`: fixture cases for each failure, shuffled-input
  determinism, byte equality outside the markers, a two-branch Git merge,
  merge order on a temporary repository, the shallow-clone refusal, and
  publication guards for `dist/` and `_site/`.
- Existing `CHANGELOG.md` sections are unchanged.
