## Unreleased — Asset watchlists show what changed since your last visit (#719, #226)

Off until `ACCOUNT_RISK_API_ENABLED` is set. No migration.

- The asset-watchlist page was written to show the change in rating since an
  asset was added and since the last visit, but the server never sent those
  ratings. `GET /api/v1/watchlists/assets` now sends them, with the name of
  each asset.
- A summary above the lists counts the assets with a higher or lower risk
  severity, no longer scored, scored again, unchanged and not comparable.
- The page says when an earlier figure was corrected, or when the model
  changed as well as the rating.
- A reload no longer counts as a new visit, nor does opening the Watch control
  on another page. A visit ends after 30 minutes.
- A rating that cannot be read is reported as that, not as "no rating".
- Rank and market cap are not sent by this route. The page says so instead of
  "Unranked" and "No cap published".
