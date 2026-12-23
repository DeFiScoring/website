# Cross-chain claim ledger (R6, #765)

Module `worker/lib/risk/bridge-ledger.js` (`bridge-ledger/1`); test `test/risk-bridge-ledger.mjs`. Read-only fixtures: no live route, transfer or RPC.

- Events are keyed by `route_version | source_event | message_id | beneficiary`. Send and receipt are idempotent, so repeated indexing changes nothing.
- Claim states: `pending, challenge, eligible, delivered, restricted, usable, refunded, unresolved`. `balances()` reports source, pending, challenge, unresolved and usable. Only **usable** funds cover a bill (`billCoverage`).
- A receipt that fails verification keeps the claim uncredited and records a distinct evidence state:
  - `finalized_origin_awaiting_destination`
  - `proof_at_strict_boundary` (moves the claim to `challenge`)
  - `proof_replaced`
  - `recipient_mismatch`
  - `wrong_token`
  - `source_reverted` (moves the claim to `unresolved`)
  - `unsupported_destination_unverified` (strict policy)
- Lateness is fixed at the first verified credit against the send's deadline, so it survives replay. Fees and conversion differences are separate ledger entries.
- `bankCredit()` is its own observation; a token receipt never implies bank credit.
- `competingInstructions()`: proposals sharing a nonce are mutually exclusive. The branch bound is the largest proposal, and every obligation stays `open` until reconciled independently.
- Legacy routes: **none supported** (`LEGACY_ROUTES`). Any legacy event is an exception, and a receipt with no send is an `exceptions` entry.

## Residual additions (S15 batch 2, 2026-12-16)

A receipt counts as verified only when origin finality (`origin_finalized: true`), destination delivery (`destination_seen: true`), and a matching recipient and token are all shown. Absent finality gives `origin_not_final`; a receipt with no recipient or token gives `receipt_incomplete`. Either way the claim stays pending and nothing is credited.
