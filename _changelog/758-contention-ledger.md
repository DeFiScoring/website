## Unreleased — Contention: deferral ledger, per-resource comparison, lane driver (#758)

- `worker/lib/reliability/contention.js` 1.1.0 replaces fixed flags with a
  deferral ledger: age comes from the clock, the quota is charged once per job,
  unknown usage stays unknown, frozen inputs come back unchanged on resume, and
  permission is checked again before delivery.
- Resource use is compared per resource (D1 calls, statements, rows read and
  written, CPU, object operations, retries) with a recorded 10% tolerance;
  unmeasured metrics are skipped with a reason.
- A synthetic lane driver covers normal, burst, partial outage, exhausted budget
  and delayed meter, with per-lane traces, oldest wait, bounded retries, the first
  limiting resource and a reversible policy. Fixture numbers only.
