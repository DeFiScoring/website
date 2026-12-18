## Unreleased — Settle checks judge the release the deploy run published (#548)

CI only. No production setting, publisher or deployment changes.

- The +5 and +30 minute settle checks in `attest.yml` no longer go red when
  the deploy run that triggered them published nothing. A run whose `upload`
  was skipped because `main` had moved on still completes as `success`; its
  settle check used to compare production with `main`'s newer head and report
  `behind` (attest run 50182266116 after deploy run 50180856677, 17 Dec).
- `scripts/settle-verdict.mjs` decides the job's colour against the commit
  the run released: `not-published`, `settled` and `superseded` are green;
  an older commit, an unstamped build, a commit not on `main` or mixed
  commits are `displaced` and red; a production or GitHub read that fails is
  `unknown`, never clean and never displaced.
- Written by S15 on 17 Dec (`2a9272ca`); that commit reached its branch after
  PR #874 had merged, so it never shipped. Carried onto `main` unchanged by
  S29.
