## Unreleased — Loss-event dates must be real calendar dates (#507)

- `taxonomyChangelogProblems()` reports `invalid_date:<version>` for a
  changelog entry whose date is present but is not a real date. An empty
  date is still reported once, as unattributed.
- Loss-event dates no longer accept impossible days such as `2026-02-30`,
  which `Date.parse` silently rolls over to March. This applies to the
  record, review and timeline fields as well as the changelog.
- The day is checked from the year, month and day digits against that
  month's length, leap years included. A valid end-of-day time such as
  `2026-01-01T24:00Z`, which `Date.parse` moves to the next day, is accepted.
