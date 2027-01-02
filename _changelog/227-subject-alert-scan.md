## Unreleased — Alert rules on assets and watchlists can be evaluated and delivered; off by default (#227, #228, #811)

A scheduled job evaluates the threshold rules on published data and sends their
alerts, with quiet hours, grouping, retries and corrections. Missing data is
reported as "we cannot check", never as cleared. It is off until migration 0071
is applied and `SUBJECT_ALERTS_ENABLED` is `"true"`.

- A rule can no longer name another account's watchlist. It is refused like one that does not exist.
- `GET /api/v1/alerts/events` lists what an account's rules recorded and what was sent.
- A dry run now replays the published history.
- A watchlist rule no longer says "back inside your limit" when the asset past the limit lost its data.
- A digest or group that fails is retried as one message, not one per alert.
- A held alert is not sent to a channel taken off its rule, or to an account suspended meanwhile.
- As for wallet alerts: an account without a paid plan now is not checked, a webhook needs Plus, and a gateway that got no answer in time counts as unknown, so nothing is sent twice.
- An alert found more than a day late is recorded as not sent, with the reason.
- Staff can also see the alerts on assets, watchlists and portfolios on the
  admin page, and record whether one with no known outcome arrived. A digest is
  one message, so all its alerts are settled together. Nothing is sent.
- A run never makes more database calls than `SUBJECT_ALERT_D1_BUDGET`, also
  when it sends a backlog. 64 alerts due at once took 341 calls and 240 held
  ones 531; both now stay within 100. What does not fit is sent by a later run,
  once, and the run reports it as `waiting`.
