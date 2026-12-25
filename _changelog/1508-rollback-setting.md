## Unreleased — One setting rolls the public ranking back to an earlier snapshot (#1508)

- `RANKING_CURRENT_SNAPSHOTS` pins the current snapshot per cohort. Unset, the
  newest is served. A value that cannot be read answers 503, so a mistake never
  undoes a rollback in silence.
