## Unreleased — Read API: names on ranking rows, and no status that reveals a withheld zero (#1423, #222, #217)

- Each `GET /api/v1/rankings/{cohort}` row now carries `ticker`, `display_name`
  and `class` from the registry, as known when the snapshot was published. A
  missing one is `null` with a reason. A later rename does not change an earlier
  snapshot. Two extra statements per page, whatever its size.
- `GET /api/v1/assets/{id}/evidence` no longer gives a value withheld under a
  source licence the status `observed_zero`, which told the reader the value was
  zero. It is `observed`. Published zeros keep `observed_zero`.
