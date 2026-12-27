# Full suite on `main` after the distribution merge (#1025)

- **Commit:** `7e20a185`, the merge of DeFiScoring/website#1438. It was the last of the overlapping usage, assistant and ratings work.
- **Command:** `npm test`, on 2026-12-26, in a clean checkout of that commit with its own `node_modules`.
- **Result:** exit 0. 613 suites and 43,674 of 43,674 checks passed.
- **Conflicts:** none left. GitHub reported the pull request as mergeable and its CI was green before the merge.
- **Over its time budget:** `build-isolation` took 128.8 s against 120 s on this shared machine. It passed.

Not covered: the browser steps that only run in `.github/workflows/tests.yml`, and any live service.
