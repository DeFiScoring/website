## Unreleased — Metered AI ledger: acceptance, ceilings, immutable prices, reconciliation (#858, #856, #857, #859, #860, #861)

Fixtures only. Nothing here binds a Durable Object, calls a model, charges, collects or changes a price. Every route stays `qualified: false`.

- S15's usage modules (#856–#861) are now on main: plan rights that keep Pro
  reporting at zero AI, Workers AI receipts, the per-payer Durable Object,
  settlement, the quote/receipt/statement builders and recurring reviews.
- No AI hold without an explicit acceptance of the exact price shown
  (`worker/lib/price-acceptance.js`).
- Members can set their own monthly AI ceiling. Each recurring review has a
  separate monthly AI ceiling; when it is spent, the AI section is skipped and
  nothing is charged.
- Price-book revisions are immutable. Usage that names no revision is no
  longer charged.
- Provider usage is reconciled against customer receipts
  (`worker/lib/usage-reconcile.js`). Any difference freezes paid dispatch.
- A per-run cost model (`worker/lib/usage-economics.js`) leaves unpriced
  infrastructure as unpriced rather than guessing it.
- Invariants and their checks: `docs/data-contracts/usage-ledger-invariants.md`.
