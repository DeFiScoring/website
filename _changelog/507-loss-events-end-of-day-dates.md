## Unreleased — Loss-event dates accept T24:00Z end of day again (#507)

- A date is valid when its day exists in that month, leap years included. It is
  checked from the year, month and day digits instead of a `Date.parse` round
  trip. That round trip moved `2026-01-01T24:00Z` to 2 January and rejected it;
  it is accepted again, as it was before #968.
- `2026-02-30`, `2026-04-31` and `2100-02-29` are still rejected.
