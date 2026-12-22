## Unreleased — Paired-study prototype with matched books (#805)

Research prototype only, on simulated data. No study session has been run, and
this is not a study result.

- New responsive board `pass3/S805Study`. Two matched fictional books each have
  9 of 10 positions priced and unknown monetary coverage (design decision D12).
  The flow goes from the watchlist to an import check, a decision, a sharing
  preview, a saved report and a read-only handoff that keeps the original
  snapshot beside a later correction.
- It covers a changed book, missing evidence, blocked sharing, offline, expired
  and denied states, each with a way back. Focus moves to each new heading.
- The moderator script, answer key and observation sheet are in
  `docs/design/issue-713/study-805-moderator.md`, outside the participant view.
- New browser check `test/prototype-713-s805.cjs`, added as a tests.yml step.
