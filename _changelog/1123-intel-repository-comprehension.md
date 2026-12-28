## Unreleased — Commit-pinned repository comprehension specialist (#1123)

- Answer architecture, symbol and direct change-impact questions from admitted relationships and complete source citations at the requested commit.
- Reuse context admission, revocation and usage-rights checks. Abstain when matching evidence cannot be cited.
- Evaluate citation accuracy and missing-evidence abstention with offline synthetic held-out tasks.
- `tools/intel/code/repository-facts.mjs` builds candidate facts from the code graph of a pinned commit. Nothing is admitted by it.
- Every fact must be shown by its own excerpt. Files that share an import line are each reported, and an answer counts the evidence it left out.
- The benchmark's task and answer files moved to a `heldout/` folder. They were marked `may_index: false` but sat where the index would take them.
- Repository facts survive a signed release. Before, a release dropped them, so the specialist could never answer from real records.
