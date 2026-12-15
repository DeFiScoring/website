## Unreleased — Score parity across surfaces; entitlement edges (#83)

- `test/score.mjs`: one stored wallet score (partial coverage 0.65) reads the
  same score, band, model and coverage through `GET /api/wallet-score`,
  `/api/health-score/:addr/history`, `/badge/:addr.svg`, `/card/:addr.svg`
  and `/share/:addr`. A newer row from another model shows under its own
  model id with its band derived from its score, never today's model or a
  stale stored band. `/history` exposes score and model only; its band is
  derived from the score, and it carries no coverage field.
- `test/billing-webhook.mjs`: entitlement edges through real webhook
  deliveries and `worker/lib/tiers.js`: `cancel_at_period_end` keeps Pro until
  Stripe's deleted event; `past_due` keeps Pro inside the paid period and is
  free after it; checkout to Pro, an upgrade to Plus and a downgrade back each
  take effect on the next request.
- `worker/lib/tiers.js` (owner decision 2026-12-15): an `active` subscription
  with `cancel_at_period_end` reads as free once `current_period_end` has
  passed, even if Stripe's `customer.subscription.deleted` never arrives. A
  missed webhook can no longer keep a paid tier past the paid period.
