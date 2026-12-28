## Unreleased — The two registry jobs are on the schedule, switched off (#1755, #153, #154)

- The comparison of the asset registry with the data providers, and the job that
  decides which assets are included, are now called once a day. Both are off, so
  each call is recorded as `skipped`. Switched on, they still do nothing until a
  licensed source is registered.
- A provider's answer that is out of date, or no newer than the last one compared,
  is no longer compared. Before, one cached answer served twice could mark an
  asset as removed by that provider.
- `GET /api/v1/coverage?scope=crosswalk` now says how old the newest compared
  listing is (`last_complete`).
