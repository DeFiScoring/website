# Usage ledger invariants (#856–#861)

Status: **fixtures only.** Nothing here is bound, deployed, priced for customers or billed. Collection, top-up and checkout stay disabled. Every route stays `qualified: false` (#857).

These are the invariants for metered hosted AI. Each one names the module that holds it and the check that would fail if it broke. Check ids `I1`–`I18` are in `test/usage-billing.mjs`. The other suites are named in full.

## Model

| Thing | What it is | Where |
|---|---|---|
| Subscription | A monthly plan right (Pro, Plus, organization). It never carries an AI token balance | `worker/lib/plan-rights.js` |
| Legacy allowance | The existing daily explanation count. It is never re-billed and never falls back to metered usage | `plan-rights.js` `decide('legacy_explanation')` |
| Hosted AI run | Metered inference on our account. Its price is shown, accepted, reserved, settled and stated | `usage-statement.js` → `price-acceptance.js` → `usage-ledger.js` |
| External assistant | An assistant the customer runs or subscribes to (ChatGPT, Claude, a local agent) reading through MCP. It uses no hosted tokens; any fee is the host's | `plan-rights.js` `decide('mcp_read')` |
| Price book | An immutable, dated revision of rates | `usage-pricebook.js` `createBookRegistry()` |
| Payer ledger | One `PayerLedger` per paying scope, run inside one Durable Object (`worker/do/payer-ledger-do.js`). D1 holds only a reporting projection of its journal | `usage-ledger.js` |

Amounts are integer nano-USD (10⁻⁹ USD). Rounding happens only on the statement total.

## Invariants

### Entitlements and inference are separate

| # | Invariant | Check |
|---|---|---|
| E1 | Pro creates, saves, reopens and exports (PDF, CSV, JSON) its own reports with **zero AI balance**. No report action consumes tokens | `plan-rights` 35; `I17` |
| E2 | Cache hits, deterministic scenarios, alert evaluation, MCP reads and local files never consume hosted tokens | `plan-rights`; `I17` |
| E3 | Hosted entitlement requires separate opt-in. A run starts only after a hold verifies that entitlement and the accepted price | `integration-pi-s36` 3.5–3.5b; `payer-ledger-do` |
| E4 | The statement lists the subscription, API data quota, held amounts, billed usage, credits and invoices as separate lines | `usage-statement`; `I17` |

#### Hosted authorization and reservation (#1020)

1. `PayerLedger.hostedEntitlement(scope)` reads the current server-controlled record for the payer, member and book and calls `decide` for `hosted_specialist_run` in the `entitlement` phase. It writes no hold and can run before price acceptance. An allowed decision returns `entitlement_ref`, a hash binding the payer, member, book, membership version and compiled plan hash to the current account kind, policy version, feature flag, opt-in and authority version. It also binds the ledger's consent withdrawal generation.
2. `PayerLedger.reserve` requires `scope.entitlement_ref` and a separate price acceptance. In the payer's serialized operation, it recomputes the decision against current authority before posting the hold. The hold journal entry records the reference. Replaying a reservation or starting dispatch also requires current authority for the recorded reference. A plan or policy change or consent withdrawal invalidates an earlier decision. Granting consent again requires a fresh decision.

In the private SQLite Durable Object, the server-side controller writes the record with `set_hosted_authority` and obtains a reference with `hosted_entitlement`. Authority versions must increase when account, policy, flag or consent state changes. Reserve requests supply the reference and scope only. Missing authority denies the request. The authority table persists independently of financial snapshots, and restored legacy holds without a reference can be canceled or expire. Existing dispatched work retains its settlement rules.

Enabling hosted runs requires a production workflow binding and a trusted producer for authority records.

### Price acceptance

| # | Invariant | Check |
|---|---|---|
| I1 | No hold, and therefore no dispatch or charge, without an explicit acceptance. `confirmed` must be the literal `true` | `I1` |
| I2 | The price accepted is the price shown: the acceptance carries the digest of the rendered quote, and an expired or insufficient quote cannot be accepted | `I2` |
| I3 | A one-off quote covers exactly its own maximum. A hold above it, or a different hold, is refused | `I3` |
| I4 | An acceptance covers one member, book, price-book revision and tariff revision only | `I4` |

### Pricing records

| # | Invariant | Check |
|---|---|---|
| I5 | A price-book revision names one content forever. Re-registering it with any change is refused; stored books are deeply frozen. A price change is a new revision with a later `effective_from` | `I5` |
| I6 | Usage that names no revision, or a revision other than the one quoted, is never charged. Settlement is refused (`rate_revision_missing` / `rate_revision_mismatch`): the job stays dispatched, its hold stays open and the callback id stays free, so a settlement priced on the quoted revision can still settle it (#898) | `I6`; `usage-ledger` 29; `usage-settlement` |
| I6a | The tariff multiplier is fixed at reservation. A plan change reprices only later reservations | `usage-ledger` 28 |

### Budget

| # | Invariant | Check |
|---|---|---|
| B1 | held + captured − refunded never exceeds any nested cap: payer, invoice capacity, member, book, and every named ceiling | `I15` (400 × 40 seeded operations); `usage-ledger` 2,000 × 50 |
| B2 | Reservation is atomic per payer. In workerd, 40 concurrent reserves against a cap of 10 give exactly 10 | `payer-ledger-do` 11 |
| I7 | A person can set their own monthly ceiling (`member:<id>`). It counts all of that member's work in the period, including work started before it was set | `I7` |
| I8 | Lowering or removing a ceiling never cuts an existing hold. Nothing new is reserved above it | `I8` |
| I9 | A recurring review reserves only under its own ceiling (`recurring:<consent>`), separate from interactive use. When that ceiling is spent, the AI section is skipped with a nonbillable notice, and alerts and the draft continue | `I9`; `usage-statement` (#861) |
| I9b | Caps nest: recurring spend still counts toward the member's and payer's caps | `I9b` |

### Settlement

| # | Invariant | Check |
|---|---|---|
| S1 | A job settles once. A redelivered callback is a duplicate; a callback id replayed against another job is a conflict | `I12`; `usage-ledger` 31 |
| I10 | Cancel before dispatch releases the whole hold with no charge. After dispatch, cancel is refused and settlement decides | `I10` |
| I11 | Partial failure: only completed, accepted work is charged. Failed tasks are nonbillable lines with their reason | `I11`; `usage-settlement` |
| I12 | A request is charged once across attempts. An unknown outcome blocks re-execution under the same key | `I12`; `ai-adapter` |
| I13 | A refund id is one reversal of one job for one amount. Refunds never exceed the capture | `I13` |
| I14 | Restore from a backup that is behind reality replays the projection, so callbacks, refunds and personal ceilings survive. A projection that disagrees freezes the scope | `I14`; `usage-settlement` |
| S2 | Any journal difference freezes paid dispatch for the payer | `usage-ledger`; `I15` |

### Reconciliation

| # | Invariant | Check |
|---|---|---|
| I16 | Every captured job is recomputed from the **provider's** counts, at the job's own revision and multiplier. A token mismatch, a capture without a provider row, a charge mismatch or an unknown revision freezes paid dispatch | `I16`, fixtures in `test/fixtures/usage-reconcile/cases.json` |
| I16a | A provider row with no receipt is vendor cost we absorb. It is reported and never billed afterwards. A neuron difference above 1% is reported for explanation | same |

### Economics

| # | Invariant | Check |
|---|---|---|
| I18 | The economics model reads no binding and opens no resource. A unit with no dated price is listed as `unpriced`, and the full margin is then `null` | `I18`, `worker/lib/usage-economics.js` |

## Reconciliation fixtures

`test/fixtures/usage-reconcile/cases.json` holds one synthetic base month and six cases:

| Case | Provider export | Expected |
|---|---|---|
| `matched` | Equal to the receipts, including the retried and timed-out attempts the customer never pays for | Passes. run1 0.0145125 = recomputed, run2 0.0018 = recomputed |
| `token_mismatch` | r3 has 360 output tokens, against 350 on the receipt | Freezes (`token_mismatch`, `charge_mismatch`) |
| `charged_without_provider_row` | r1 is missing | Freezes |
| `provider_row_without_receipt` | An extra row the adapter lost | Passes; reported as absorbed vendor cost |
| `neuron_difference` | r4 shows 5% more neurons | Passes; reported |
| `overcharge` | The ledger captured one cent more (simulated defect) | Freezes (`charge_mismatch`) |

## Economics (synthetic, per run)

`runEconomics()` on the #857 example run (three 20b specialists and a 120b editor, provider counts):

| Line | Value | Source |
|---|---|---|
| Customer charge | 0.0145125 USD | Synthetic list rates × 5 (no tariff agreed) |
| Vendor inference | 265 neurons = 0.002915 USD | $0.011 per 1,000 neurons, read 2026-12-16 |
| Durable Object requests | 4, unpriced | Price not recorded here (#793 / #884 D10) |
| D1 projection rows | 4, unpriced | same |
| Margin before infrastructure | 0.0115975 USD | the two lines above |
| Margin | `null` | Infrastructure is unpriced |

The free daily neuron allowance is per account, so the per-run figure ignores it (conservative). The model prices nothing that has no dated source.

## Not covered (stated)

- **True distributed concurrency** is exercised in local workerd only (`payer-ledger-do`). The Durable Object is not bound in `wrangler.jsonc` (S03, owner-approved binding).
- **The provider export format is assumed.** The fixtures use a per-request row. Whether Cloudflare offers per-request usage export, and in what form, is unverified. The `usage` object of the binding response is not documented for these models (`workers-ai-usage.md`).
- No live AI call, no real price, no collection.
