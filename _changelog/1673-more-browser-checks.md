## Unreleased — Twelve browser suites now run on every pull request (#1673, #200)

- A second browser job, "More browser checks", runs twelve suites that no
  workflow ran before. "Tests result", and so the required CI verdict, waits
  for it. The first browser job was close to its 20-minute limit.
- `test/research-live-a11y.cjs` waits for the empty changelog message instead of
  reading the page while it loads.
- The replay of past failures (`test/intel-regression-fixtures.mjs`) runs in the
  same job, which fetches the full history for it.
- `test/workerd-runtime.mjs` waits for the Worker's log lines before it reads
  them. The unknown-cron check failed when a line came late, and the "no job
  threw" check could pass too early.
- Usage page: a price dialog that was dismissed and reopened at once now keeps
  its "Accept new limits and resume" action. Before, the button closed the
  dialog and nothing was accepted.
