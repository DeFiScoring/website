## Unreleased — The deploy test job gets 20 minutes, not 10 (#1295)

- `deploy.yml`'s `test` job now has the same 20-minute limit as the Worker integration suite in `tests.yml`, which runs the same `npm test`. On 2026-12-22 the suite outgrew the 10-minute limit: runs 51029221144 and 51039625743 were cancelled mid-suite, so nothing was built or uploaded. The gate is unchanged: a failed or timed-out suite still stops the deploy.
