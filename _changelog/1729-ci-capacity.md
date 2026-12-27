## Unreleased — CI: internal documents no longer start the browser jobs (#1729)

- A pull request that changes only internal documents, such as `docs/STATUS.md` or a change note, no longer builds the site and runs the browser checks, about 24 minutes of machine time. The other checks still run. Any other file, or any doubt about what changed, runs everything, and "Tests result" accepts a left-out job only when the decision itself succeeded.
- Dependency review and Source quality are now one job, "Dependency review and source quality", so a pull request waits for one machine less.
- The job summary lists the 20 slowest suites with their time budgets, and `scripts/suite-budgets.mjs` proposes budgets from measured times.
- The release record suite no longer runs twice in the same job.
- `tests.yml` builds the site once, packs it as an artifact and tests those exact files in three browser jobs of about the same length. Before, two jobs built it separately, and the longer one took 17 minutes. No check was removed.
- The evidence of the three jobs is joined into one record. It is refused when a job or a script is missing, or when a job tested another commit, lockfile, run or built site.
- A deploy now runs and requires all 67 page checks. Before, its evidence named 40: it left out the second browser job, the Pro shell check and every suite not called `-ui` or `-a11y`.
- CI refuses a new file over 300 KB (#1727), and the job summary lists Worker modules that nothing deployed imports (#1733).
