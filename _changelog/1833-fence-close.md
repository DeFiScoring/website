## Unreleased — A writer that paused before publication was closed cannot commit after it reopens (#1833, #755)

- Closing the recovery fence while writers may be at work now starts a new generation and drops their leases.
- Nothing in production uses the fence yet.
