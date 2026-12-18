## Unreleased — Public routes no longer return exception text (#1054)

- When a public route fails, the response now carries a fixed message with
  the same status code, not the exception's own text. Before, a database
  outage on the watchlist or vote routes returned the D1 driver message, with
  table and column names. AI, catalogue and source-fetch failures returned the
  upstream error. An unhandled error anywhere returned `Internal error:` plus
  the message (S12 criterion 48, #944).
- The top-level catch now answers `{"success":false,"error":"internal_error"}`.
  Other routes keep their existing message without the appended detail, for
  example `DB read failed`.
- The detail is still logged server side, tagged with the route
  (`worker/lib/error-body.js`).
- `test/error-exposure.mjs` makes each of these routes fail on purpose and
  checks that the response no longer carries the error text. The list of
  remaining sites drops from 21 to 9: admin, the signed Stripe webhook,
  signed-in report helpers and internal results.
