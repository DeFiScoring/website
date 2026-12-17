# Batch ratings, signed events and embeds (#799)

Status: **proposed; not routed, not scheduled, no outbound delivery.** Module: `worker/lib/ratings-distribution.js`. Built on the `/api/v2` ratings resolver (#797, `docs/data-contracts/ratings-v2.md`): a batch row, an event and an embed answer under exactly the same rules as one API read. Tests: `test/ratings-distribution.mjs`.

## Batch

- **Creating a batch.** `createBatch(registry, { tenant, key, subjects[≤100], as_of? })`.
  - The same tenant, key and request give back the same batch (a replay).
  - The same key with another request is refused with `idempotency_conflict`.
- **Running it.** `runBatch` advances at most `step` rows from the cursor. A settled row is immutable: its `revision` and `digest` are the evidence version it was answered with. A rerun or resume skips it.
- **Row outcomes:**
  - `good`: a value, every component present, full coverage;
  - `partial`: answered, but with a null rating, a missing component or partial coverage;
  - `denied`, `unsupported`, `not_found`, `stale`, `unavailable_store`;
  - `cancelled`, `expired`, `pending`.
- **Quota.** Quota is taken per row. Rows refused before quota (denied, unsupported) cost nothing. An exhausted quota pauses the batch with `retry_after_s` and leaves the remaining rows `pending`.
- **Billing.** One charge per answered row and revision (`<batch>:<row>:<revision>`). Repeating the job never adds a charge.
- **Cancel and expiry.** `cancelBatch` turns pending rows into `cancelled`. Past `expires_at` (1 h), pending rows become `expired` and no values are served.
- **Reading results.** `batchResults` pages at most 25 rows at a time, for the creating tenant only. Authorization is rechecked per row when results are read: a row answered under a grant the tenant has since lost comes back `denied` with no value.

## Events

- **Shape.** `makeEvent({ type: correction | withdrawal | status, subject, revision, predecessor, occurred_at })`. The id is a hash of the content, so the same event always has the same id.
- **Signature.** `X-DeFiScoring-Signature: t=<ms>,v1=<hmac-sha256 of "t.body">`. This is the same scheme as alert webhooks (`worker/lib/webhook.js`). The receiver tolerates ±5 minutes.
- **Fixture receiver** (`fixtureReceiver`):
  - rejects a bad signature or a stale timestamp;
  - records a repeat as `duplicate`, with its attempt number;
  - holds an event whose predecessor revision it has not applied (`held_for_predecessor`) and applies it right after that predecessor (`applied_after_predecessor`);
  - marks the subject `withdrawn` on a withdrawal and keeps the history.
  Every entry records `event_id`, `attempt` and `disposition`.
- **Delivery** (`deliver`):
  - **Strict tenants** use the in-process fixture receiver only. There are zero outbound deliveries and `transport` is never called.
  - **Other tenants** use an injected transport, with a per-attempt timeout and at most 3 attempts. A 4xx is not retried. The outcome is `delivered`, `timeout`, `failed` or `rejected`, with the number of attempts.
  - No transport is wired in this branch.

## Embeds

- **Model.** `embedModel(apiResult, { nowMs, expires_at })` keeps the permitted fields only: value, scale, direction, observed date, revision, correction and supersession flags, and the methodology link.
- **Withholding.** The card is `withheld`, with no value, when any of these holds:
  - the API refused the read (for example `stale`);
  - the embed expired;
  - the rating was retracted (withdrawn);
  - there is no value.
  A previously current card never keeps showing its old value.
- **Rendering.** `renderEmbed(model, { theme: light | dark })` gives self-contained HTML: no script, remote font or image. The card carries standalone screen-reader text (`embedText`).
- **Browser check.** Headless Chromium at 280 and 390 px, light and dark:
  - the current card fits without horizontal overflow;
  - after expiry the old value appears nowhere on the page;
  - no request is made.

## Not done here

- **Routes and scheduling.** Batch routes and a Durable Object or queue to run them go through S03 (#200).
- **Real outbound delivery.** Webhook endpoints, secrets and SSRF checks at registration (reuse `validateWebhookUrl`).
- **Sandbox keys and usage controls** are #798.
- **Real screen readers** were not run; the browser check is structural.
- **Phone and desktop design frames** are owner design work. The cards above are the HTML states they should show.
