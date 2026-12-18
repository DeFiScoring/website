## Unreleased — Changelog notes take merge order from main's history (#999, #598)

- `scripts/changelog.mjs` reads the landing order from `--landed-ref`, which defaults to `origin/main` when the clone has it and otherwise to `HEAD`. The ref is named in the output. On a PR branch that had merged main, every note brought in by that merge used to tie and fall back to number order, and that order reached main through #946.
- `CHANGELOG.md` is refreshed to main's landing order. The notes are the same, and nothing outside the assembled region changes.
- On a shallow clone, `test/changelog.mjs` now reports the merge-order check as not run instead of leaving it out of the total.
