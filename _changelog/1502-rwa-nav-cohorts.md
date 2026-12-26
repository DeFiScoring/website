## Unreleased — Real-world assets are ranked in two cohorts at issuer NAV (#1502)

- `/api/v1/rankings/` now accepts `rwa-distributed` and `rwa-represented`, the
  two cohorts the owner chose. They serve supply × issuer NAV per token as
  `rwa_nav_value`, labelled "not market cap". The single `rwa` cohort, which
  would have called the value a market cap, is gone. No snapshot used it.
- Each row says how old the NAV was, which source and series it came from, and
  who reviewed a curated value, by role.
- **Fixed:** the peers of a real-world asset came from the general ranking, which
  lists it only as excluded, so it had none. They now come from the cohort that
  ranks it.
