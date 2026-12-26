# Usage ledger invariants (#856–#861)

Status: **fixtures only.** Nothing here is bound, deployed, priced for customers or billed. Collection, top-up and checkout stay disabled. Every route stays `qualified: false` (#857). `test/paid-ai-locks.mjs` checks each of the five locks on charging separately.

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
2. `PayerLedger.reserve` requires `scope.entitlement_ref` and a separate price acceptance. In the payer's serialized operation, it recomputes the decision against current authority before posting the hold. The hold journal entry records the reference. Replaying a hold that has not started, or starting dispatch, also requires current authority for the recorded reference. A plan or policy change or consent withdrawal invalidates an earlier decision. Granting consent again requires a fresh decision.

In the private SQLite Durable Object, the server-side controller writes the record with `set_hosted_authority` and obtains a reference with `hosted_entitlement`. Authority versions must increase when account, policy, flag, plan end or consent state changes. The record must say when the paid period ends (`plan_ends_at`, or `null` while the plan renews by itself). From that moment, on the object's own clock, the account counts as `expired`: no decision, no hold, no start, no further model call, and a weekly review pauses. No event has to arrive for this. Reserve requests supply the reference and scope only. Missing authority denies the request. The authority table persists independently of financial snapshots, and restored legacy holds without a reference can be canceled or expire.

Membership, policy version, caps and tariff still come from the trusted `PAYER_LEDGER_AUTHORITIES` binding. The object checks the member and the membership version itself, so the request carries no permission field. `hosted_entitlement` needs the same binding, places no hold and saves nothing.

Once a job has started, a replayed reservation only reports it. If the member has withdrawn by then, the coordinator makes no further model call and settles the run as undelivered: nothing is charged and the hold is released. An attempt with an unknown outcome is reconciled first.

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
| B2 | Reservation, pending dispatch and the idempotency index commit in one SQLite transaction per payer. In workerd, 40 concurrent reserves against a cap of 10 give exactly 10 | `payer-ledger-do` |
| B3 | The Durable Object validates policy, membership and permission from the trusted authority at admission. Dispatch rechecks permission and quote expiry before claiming the pending effect | `payer-ledger-do`, `agent-orchestrator` |
| B4 | The active period has its own caps. Older holds and their captures remain in the period that reserved them. Job keys and callback IDs remain unique across periods | `payer-ledger-do` |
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
| I13 | A refund or approved downward adjustment is one compensating entry for one capture. Combined credits stay within the original capture | `I13`; `usage-settlement`, `payer-ledger-do` |
| I14 | Backup recovery compares overlapping entries and validates the contiguous replay before applying the result. Broken sequence, scope, digest or balance evidence freezes the payer | `I14`; `usage-settlement` |
| S2 | A reconciliation difference freezes paid dispatch for the payer across billing periods. The check ties the accepted digest, holds, credits, limits and statement balance to the journal | `usage-ledger`; `I15`; `usage-settlement` |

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

## #858 reservation verification (2026-12-22)

The fixture worker binds one SQLite Durable Object per payer and injects trusted payer configuration. The caller supplies its authorized identity and accepted quote. Period, membership versions, allowed members, caps and tariff come from the binding. Policy changes use a new policy revision. No reservation or dispatch falls back to D1 or a cached balance. D1 remains a reporting projection.

**Serialized replay.** `test/usage-ledger.mjs` runs 2,000 seeds (`1` through `2,000`) with 50 transitions each. The synthetic caps are 100,000,000 nano-USD per payer, 91,000,000 invoice capacity, 60,000,000 per member, and 86,000,000 and 40,000,000 for the two books. All 100,000 transitions stayed within those caps. Holds, captures and refunds reconciled after each sequence.

**Concurrent requests in local workerd.** `test/payer-ledger-do.mjs` sends overlapping Worker requests to the SQLite Durable Object. It verifies the following expectations with synthetic identities and amounts.

| Fixture | Expected | Observed |
|---|---|---|
| 40 distinct reservations of 10,000,000 nano-USD against a 100,000,000 payer cap | Admit 10 and refuse 30 | 10 admitted, 30 refused, 100,000,000 committed after restart |
| Two reservations of 60,000,000 nano-USD against the same payer cap | Admit one | One admitted |
| 20 submissions of the same quote key, then submissions with changed maximum, tariff, rate, membership or month | One original job, exact replays, changes refused | One job, 19 replays, each change returned `idempotency_conflict` |
| Membership changes after reservation, quote expires before dispatch, or authority disappears | No dispatch. A persisted balance cannot authorize new spend | `stale_membership`, `quote_expired` and `authority_unavailable` respectively |
| December keeps a dispatched 10,000,000 hold as January reserves 100,000,000. The December callback is delivered 10 times and then submitted against January | One December capture, full independent January hold, callback rejected against another job | December captured 2,000,000 and released 8,000,000. January stayed at 100,000,000 held. Nine deliveries were duplicates and the cross-job callback conflicted |

The orchestrator fixture checks that inference starts only after the ledger grants dispatch and that a lost settlement reply retries the same callback without repeating inference.

The workerd evidence covers one runtime and a SQLite restart. Cross-colo routing, migration of deployed objects and a live authority binding require separate verification. The production Worker configuration has no payer binding. The provider export format remains a fixture assumption. [Workers AI usage review](workers-ai-usage.md)

## #859 settlement verification (2026-12-22)

A usage entry stores unique provider attempts and their observed counters and neurons. It also records the rated amount before the tariff. The capture and usage entry both carry the digest of the accepted output. The journal binds each entry to its original run, payer, period, member, book, policy, tariff and rate revision. A completed or delivered partial run can settle accepted work. When work produces no accepted output, permission is lost, or the result is withheld, release records return the hold while the usage entry retains the available provider evidence.

Exact callback replays return the original amounts. An agreed refund posts a `reversal`. An approved downward correction posts an `adjustment` with its own ID and reason. Both reduce the original period’s billed usage and together cannot exceed the original capture. Statements show the two kinds separately and round only their final total. Subscription entitlements, invoice state and collected cash remain separate from these synthetic amounts.

Never-dispatched holds expire and release. An uncertain or dispatched run whose reconciliation deadline passes keeps its hold and enters review. The fixture deadline is 24 hours from reservation. An unresolved attempt cannot dispatch again. A missing or wrong price revision follows the December 18 owner decision in #898. It leaves the hold open and the callback available for correctly priced evidence.

| Redacted fixture | Expected | Observed |
|---|---|---|
| Three 20b attempts at 2,000 input / 350 output and one 120b attempt at 3,000 / 450 on `synthetic-2026-12-15`, with a fivefold tariff | Reserve 22,950,000 nano-USD, capture 14,512,500, release 8,437,500, retain 265 fixture neurons | Exact amounts and four unique provider receipts. The statement displays $0.01 after rounding |
| Withheld partial result, revoked permission, over-cap calculation or unavailable counters | Zero capture and complete release with the available vendor evidence | All four cases released the hold. An estimate supplied no vendor count. A delivered partial fixture charged its one accepted 20b attempt at 2,525,000 nano-USD |
| Dispatched run with a delayed or replayed callback | Keep the hold until reconciled. Capture once after valid delivery | The repeated callback produced zero additional captures. Missing and mismatched rate revisions left the original hold and callback open |
| Late 512,500 nano-USD adjustment plus a 1,000,000 nano-USD refund against the four-call capture | Two compensating entries with a 13,000,000 nano-USD exact net after replay | Both IDs survived restore and the statement matched at 13,000,000 nano-USD |
| Replay missing a terminal row, replay with a sequence gap or another payer identity, or a changed accepted digest | Freeze without accepting an incomplete posting | The replay cases left the backup journal and callback map intact. A digest mismatch froze reservation and dispatch |

Backup verification uses the typed journal projection supplied by the fixture. Live D1 restore fencing and the guarantee that a projection covers the full recovery window remain with #755. No live usage, cash collection or deployed recovery job is exercised here. [Settlement fixtures](../../test/usage-settlement.mjs) · [Workerd checks](../../test/payer-ledger-do.mjs)
