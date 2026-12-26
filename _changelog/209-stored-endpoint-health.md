## Unreleased — The nodes page can show stored endpoint health (#209)

- Migration `0089_endpoint_health.sql` adds one table: one bounded row per
  endpoint per UTC day. It refuses values shaped like a URL.
- The two admin node routes also return stored health: last verified block,
  lag, reorg depth, p95 latency, errors, source divergence and fallback state.
  A measurement older than the probe interval reads "unknown", never healthy.
  Without the table the routes answer as before and health is "unavailable".
- `/admin/nodes/` shows it, on desktop and on a phone. The page stays read-only.
- "Finalized checkpoint" on node detail is now "Last verified block", which is
  what the value is.
- `recordHealthSnapshot` stores a snapshot with bounded retries, and
  `healthGate` can keep unhealthy sources out of routing. Neither is in use.

Nothing writes stored health in production yet, so the page reads "Unknown"
there. No cron job, workflow, setting or routing behaviour changed.
