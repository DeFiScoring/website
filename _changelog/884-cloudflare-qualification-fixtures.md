## Unreleased — Cloudflare qualification on fixtures: admission, Gateway gates, strict reads, outbox, rewind, position math, costs (#884, #712)

Fixture-only work for #785–#789, #791 and #793. Nothing is wired into a route, binding or migration, and no live source is called.

- #785: `docs/decisions/cloudflare-network-admission.{json,md}` holds 25 network decisions. Ethereum is candidate-only and the other 24 are blocked.
  - Sepolia and the fixture chain are kept in test namespaces.
  - `worker/lib/network-admission.js` gives the requested source, the effective source and the reason for each read. An unknown chain, an obsolete or unsigned revision, or a bridge deposit never selects live ingestion.
  - The default mode (#258) is unchanged.
- #786: `worker/lib/gateway-eligibility.js` and a public record that holds statuses only.
  - Silence is never approval, and a missing quote counts as an unknown cost.
  - Five uses are decided separately, with no inheritance between them. A lapsed gate counts as blocked.
  - Test access is decided separately from commercial release.
- #787: `worker/lib/chain/strict-gateway.js` reads from one source and never falls back to another provider. Backoff is bounded.
  - Each failure is classified.
  - Fixtures cover the 1/127/128/129 lookbacks and the 799/800/801 log splits.
  - Reads are pinned to a block hash. A hash that differs between the start and end of a read is detected.
  - A proof anchored to the same gateway is reported as self-consistency only, not independent consensus.
  - Method matrix: its test and mainnet columns stay unverified.
- #788: `worker/lib/chain/ingest-outbox.js` simulates the ingestion write path:
  - a fenced-lease coordinator and a content-addressed outbox;
  - a crash matrix showing that each event takes effect exactly once;
  - four watermarks guarding the release pointer;
  - batches of 10, 5 retries, and dead-letter replays with receipts.
- #789: `worker/lib/chain/fork-recovery.js` handles reorgs and backfill:
  - classifies forks and quarantines a fork, with independent review before release;
  - rebuilds as a new generation and activates it only after its digest is checked;
  - a range runner that halves its range, splits filters, stops at a gap, suspends and records a no-go;
  - a resumed run gives the same result as a clean run.
- #791: `worker/lib/position-math.js` computes exact LTV, health factor and buffer, with protocol (WAD) and display rounding.
  - It covers the 12,500 / 8,000 / 80% table and positions below, at and above the threshold that all display 1.00.
  - Each input defect has an explicit outcome.
- #793: `worker/lib/cost-model.js` and `docs/architecture/pilot-cost-profiles.json` project costs over 36 months for 4 profiles.
  - Credits and grant expiry are reconciled, and USD/CHF needs a dated rate.
  - Unpriced meters stay variables, so the totals are lower bounds.
  - Unit costs and D1-vs-R2 operation counts are included.
- Contract: `docs/data-contracts/cloudflare-qualification.md`.

Gap-fills (S12, stacked on this PR):

- #785: the generated admission view escapes backslashes before pipes, which closes CodeQL alert js/incomplete-sanitization. The view's bytes are unchanged.
- #788: `missingRanges()` (also exported as `gaps()`) reports each missing block range with an alert flag, instead of only a held watermark.
- #788: when a window arrives again with a different hash or end, or overlaps a held window, it is refused before any write. The refusal is recorded as a fork signal and routed to fork classification.
- #789: a rewind reports the balances and alerts it changes.
- #793: cost totals roll up into storage, replay, API, report, shared ingest and platform, and reconcile against gross. Replay usage has its own cost line; a shared meter's allowance is counted once. New `replay_1000_blocks` unit vector, proposed and not measured.
- #785–#791: the seven suites from #884, plus the new `test/qualification-gaps.mjs`, are registered in the runner.
- Verification record: `docs/verification/2026-12-18-qualification-s12.md`.
