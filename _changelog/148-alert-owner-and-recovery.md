## Unreleased — Operational alerts name an owner and a first recovery step; divergence records what it compared; restore drill times each data class; support delivery list hides secrets (#148, #201, #531, #759)

- Each scheduled-job status (#148) now carries the owning issue and, when it
  raises a warning, a recovery action for that state. Delayed work (runs
  succeed, backlog too old) and failed work (runs fail) keep separate states,
  separate wording and separate actions.
- A source-monitor incident notice (#201) names the monitor's owning issue
  and the first step for its state.
- A diverging source now records which two sources were compared, each value
  and when it was observed, and the gap between the observations. Values
  observed more than one interval apart are flagged.
- The admin alert-deliveries list no longer returns the tenant's alert
  content. It shows only a masked destination: the origin of a webhook URL,
  the first character and domain of an email, and the last four digits of a
  telegram chat. A URL in an error message is cut to its origin. Replay still
  sends to the full destination, read on the server.
- Each release-gate hold (#759) carries its expected response: whether
  publication or the release is held, the first action, and the owner.
- The local restore drill (#531) reports verification time for each data
  class it exercises, and names the classes it does not exercise as
  unmeasured. These are fixture timings, not recovery-time objectives.

Follow-up: health wiring

- `GET /api/admin/health?view=baseline` (`health.read`) exports the one-week job
  baseline. Nothing produced it before.
- The `job_run` log line now carries `depth` and `lag_ms`, which were always
  null. A failed read leaves them null and does not affect the job.
