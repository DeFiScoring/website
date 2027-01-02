# Chain History API: prepaid credits and billing (#1882)

Parent: #1871. Rights: [commercial-history-rights.md](commercial-history-rights.md) (#1872). Public answers and errors: #1873.

**State: proposed, on fixtures.** No configuration binds the ledger, no tariff exists, no payment provider is connected and nothing is sold.

| File | Job |
|---|---|
| `worker/lib/history/tariff.js` | Checks a versioned tariff in whole credits. None is committed |
| `worker/lib/history/credit-ledger.js` | The books of one paying organization |
| `worker/do/history-ledger-do.js` | The same ledger as a Durable Object, one per organization |
| `worker/lib/history/paid-read.js` | Joins rights, ledger, source and cache for one answer |

## One paid answer

1. **Rights.** Without a right, nothing below happens.
2. **Hold.** The full price is set aside, if balance, organization limit and project limit allow it. Same transaction, so concurrent calls cannot share a credit.
3. **Source or cache.** Trying several sources does not change the price.
4. **Check.** An incomplete or invalid answer is not charged.
5. **Charge,** once.
6. **Rights again.** If the right ended meanwhile, the charge is given back.
7. **Send.**

**The answer leaves only after the charge is booked.** After a crash or a lost reply, the customer can repeat the request with the same key.

| What happens | Charge |
|---|---|
| Refusal, gap, timeout, source failure | None. The hold is given back |
| Worker disappears | None. The hold ends after two minutes, and a late charge is refused |
| Reply of the ledger lost | The charge is asked for again and counts once |
| Lost again | Nothing is sent. The result is `charge_unconfirmed` with no usage figure. The same key clears it up |
| Same key, same request | The original receipt. The answer is read again without a charge |
| Same key, other request | `idempotency_conflict` |
| Same key after a hold was given back | A new attempt. The old one can no longer charge |
| Paid answer has changed since | `result_changed` with the receipt. A person decides about a refund |
| Answer from the cache | As the tariff says: `same_price` or `free` |

**Batch:** each member has its own key, price and outcome. Its fingerprint covers the whole batch, so a changed batch conflicts.

**Month:** a hold counts for the month in which it was made (UTC), also when it is charged or given back later.

**Tariff change:** open holds keep their price. A request with an old version is refused with the new quote.

## Payments

- A purchase is credited once per payment, however many events arrive. The caller must have checked the event's signature first (`verifyWebhook` in `worker/lib/stripe.js`).
- A test payment never credits a live ledger, and the reverse.
- A refund covers unused credits only, never more than was bought.
- A chargeback takes back the rest of the purchase, also below zero. New calls then stop. A won dispute restores the same amount.

## Books

- Each movement is one small row with a unique key and is never changed. No monthly snapshot is rewritten.
- Every 500 rows a checkpoint is written, after the sums were recomputed from the rows.
- `audit({ full: true })` also checks each hold, each limit and each purchase.
- **Any difference stops new holds and charges.** Only a person can clear that, with a reference, and only once a full audit is clean.
- `outbox` and `acknowledge` export the rows. An unconfirmed row is sent again with the same key.

## Measured in a local workerd

`test/history-ledger-do.mjs` prints these. They are not a service level.

| Figure | 2 January 2027 |
|---|---|
| Storage per paid answer | about 505 bytes, so about 50 GB for 100 million |
| Rows written per paid answer | 11 |
| One payer, over local HTTP | about 400 paid answers a second |
| Full audit of 6,000 rows | about 13 ms |

A full audit reads every row. On a very large ledger it needs to run in parts, which is not built.

## Proposal: reporting table

Statements across organizations need a copy in D1. **No migration is included.** Proposed: `history_ledger_entries` with `payer_ref`, `seq`, `effect` (unique with `payer_ref`), `kind`, `ref`, the four amounts and `at`. The outbox fills it. The ledger stays the authority.

## Codes missing in the contract (#1873)

`idempotency_conflict`, `in_progress`, `quote_changed`, and one code for "billing is stopped". `PUBLIC_CODE` maps the others and marks these as `null`. The contract also needs a header for the customer's key.

## Open

- Tariff, cache rule, credit expiry, refund rules and limits: owner.
- How long rows and keys are kept. Nothing is deleted today.
- Invoiced customers: not built. An organization has prepaid credits only.
- Binding, payment provider and live use: separate approval.

**Undo:** revert the change. Nothing uses these files.
