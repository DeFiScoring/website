## Unreleased — Alert rules on assets and watchlists can be evaluated and delivered; off by default (#227, #228, #811)

A scheduled job evaluates the threshold rules on published data and sends their
alerts, with quiet hours, grouping, retries and corrections. Missing data is
reported as "we cannot check", never as cleared. It is off until migration 0071
is applied and `SUBJECT_ALERTS_ENABLED` is `"true"`.

- A rule can no longer name another account's watchlist. It is refused like one that does not exist.
- `GET /api/v1/alerts/events` lists what an account's rules recorded and what was sent.
- A dry run now replays the published history.
