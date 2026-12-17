## Unreleased — Loss-event dates must be real calendar dates (#507)

- `taxonomyChangelogProblems()` reports `invalid_date:<version>` for a
  changelog entry whose date is present but is not a real date. An empty
  date is still reported once, as unattributed.
- Loss-event dates no longer accept impossible days such as `2026-02-30`,
  which `Date.parse` silently rolls over to March. This applies to the
  record, review and timeline fields as well as the changelog.
