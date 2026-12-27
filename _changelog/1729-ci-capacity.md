## Unreleased — CI: internal documents no longer start the browser jobs (#1729)

- A pull request that changes only internal documents, such as `docs/STATUS.md` or a change note, no longer builds the site and runs the two browser jobs, about 24 minutes of machine time. The other checks still run. Any other file, or any doubt about what changed, runs everything, and "Tests result" accepts a left-out job only when the decision itself succeeded.
- Dependency review and Source quality are now one job, "Dependency review and source quality", so a pull request waits for one machine less.
- The job summary lists the 20 slowest suites with their time budgets, and `scripts/suite-budgets.mjs` proposes budgets from measured times.
- The release record suite no longer runs twice in the same job.
- CI refuses a new file over 300 KB (#1727), and the job summary lists Worker modules that nothing deployed imports (#1733).
