## Unreleased — Repair-pattern candidates from confirmed root causes (#1107)

- `tools/intel/lib/repair-patterns.mjs` turns confirmed root-cause links into repair-pattern candidates. Each candidate carries the failure shape, the reviewed fix, the failing runs before it, the passing runs after it, and where it applies. It is bound to a content digest and is never marked admitted.
- A candidate is refused for any of these:
  - an unreviewed, self-approved or stale-approved fix;
  - a claim with no failure before the fix or no pass after it;
  - a change that only edits tests;
  - file data from another pull request;
  - links that mix repositories or failure kinds.
- Candidates are handed to independent admission (INT-025) in quarantine, in the shape its validator accepts. The caller must name the submitter, and an excluded reviewer who cannot be named is refused, not dropped. Nothing is admitted here.
- Fixture-only, offline; nothing runs in CI yet. Status: provisional until INT-001 (#1069) is accepted.
- A test change with only a document or changelog note beside it is refused as a test-only repair.
- A "repair" that changes no code (only documents, comments beside tests, or test helpers) is refused as `no_code_change`.
- More test files are recognised (`e2e/`, `spec/`, `*.snap`, `*_test.*` and others, in any letter case), so changing only those is not a repair.
- Code whose name resembles a test or a document, such as `product-spec.ts`, `license.ts` or `requirements.txt`, counts as code again. Python, Go, Ruby and Java test files are recognised.
- Data, scripts and pages that share a name with a document (`news.json`, `bin/install`) count as code. Test tool settings do not.
- Measured on 285 paths of real public packages, labelled blind: 272 are read correctly, against 236 before. Test files rise from 64 to 75 of 77; 9 metadata and example files are now misread.
- Admission submissions are checked by INT-025's own validator, and name the pattern by the identity that INT-025 can promote. Before, a submitted pattern could never be admitted.
