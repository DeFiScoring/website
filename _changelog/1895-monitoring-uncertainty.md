## Unreleased — The staff Health view says when a job's state is no longer confirmed (#1895, #753, 2 January 2027)

- **Two intervals without a completed run** now make a job's monitoring `uncertain`. Before, the page kept showing HEALTHY until the alarm at three intervals. It now reads NOT CONFIRMED with the time of the last completed run, and Health adds a warning. The alarms themselves did not change.
- **A disabled job shows its reason** on the page.
- `GET /api/admin/health`: each row of `job_queues` has a new field `monitoring`. All other fields are the same.
- Data state: nothing is stored and no migration is needed. The public status page did not change.
