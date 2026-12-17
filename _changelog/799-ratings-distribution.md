## Unreleased — Batch ratings, signed event receipts and embeds, not routed (#799)

- `worker/lib/ratings-distribution.js`, built on the #797 resolver.
- **Batch:** bounded and idempotent, with a cursor, quota pause, cancel and
  expiry.
  - Settled rows are immutable, and billing is one charge per answered row
    and revision.
  - Authorization is rechecked when results are read.
- **Events:** correction, withdrawal and status events, signed with the
  webhook HMAC scheme.
  - A fixture receiver handles duplicates, out-of-order corrections and
    stale signatures.
  - Delivery records attempts, timeouts and dispositions.
  - Strict tenants make zero outbound deliveries.
- **Embeds:** light and dark cards with permitted fields and screen-reader
  text. A card is withheld on expiry, retraction or a refused read; checked
  in Chromium at 280 and 390 px.
- Contract: `docs/data-contracts/ratings-distribution.md`.
- `test/ratings-distribution.mjs`: 40 checks.
