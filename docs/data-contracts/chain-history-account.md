# Chain History API: account, statement and sandbox (#1883)

Parent: #1871. Uses the [gateway](chain-history-gateway.md) (#1881), the
[ledger](history-credit-ledger.md) (#1882) and the
[rights](commercial-history-rights.md) (#1872).

**State: proposed, on samples.** No customer can use it. There is no route, table,
key, price or switch for it. The sandbox page is behind `history_sandbox`, which is off.

| File | Job |
|---|---|
| `tools/history/account/account.js` | Members, projects and keys of one organization. Answers the gateway's `resolve()` |
| `tools/history/account/roles.js` | Who may do what |
| `tools/history/account/spend.js` | Cost before a call, use of a limit, alerts |
| `tools/history/account/statement.js` | Monthly statement and CSV |
| `tools/history/account/support.js` | One request by its ID |
| `tools/history/account/coverage.js` | Ranges, gaps and age of a measurement |
| `scripts/history-sandbox/` | The page, built to `/developers/chain-history/` |

## Keys

A key belongs to one project, and to some of the networks and reads that the
organization bought. It is shown once. Only its SHA-256 is kept, so nobody can read
it back. A replaced key works until the end of an overlap of at most seven days.
A key ends at once when it is revoked, or when its maker leaves or moves to a role
that may not manage keys. That end is final and has a log entry: the key does not
work again when its maker gets the role back. The keys of a closed project end too.

## Roles (proposal)

| | Owner | Developer | Finance |
|---|---|---|---|
| Networks, use of limits | yes | yes | yes |
| Keys, look up requests | yes | yes | no |
| Limits, alerts, statements | yes | no | yes |
| Members | yes | no | no |

The last owner cannot be removed.

## Limits and alerts

The ledger refuses a read that would pass a monthly limit, for a project or for the
organization. A limit that nobody set refuses too. Alerts are shares of a limit that
the customer chooses. An empty balance refuses every read too, whatever the limits say. Each is due once per month and limit. **Nothing sends them yet.**

## Statement

- One statement for all projects, per calendar month in UTC.
- Every charge, reversal, purchase and refund is a line. A free refusal has no line.
- A reversal is a line in the month it happens. A closed month never changes.
- If the lines and the balances do not agree, there is no statement.
- **The books are checked each time.** The first page of `movements` runs the full audit, without writing. If it finds a difference, or the ledger is stopped, there is no statement for any month. Stopping the ledger is the job of `audit`: it runs every 500 rows by itself (since the last checkpoint), and in full when the back office asks. When, is not decided. A very large ledger needs a full audit in parts, which is not built.
- `reference` in the CSV holds the customer's own `Idempotency-Key`, if they sent one, so that they can match a charge with their order. Finance therefore sees it, and support does not. It must not hold a secret or personal data.
- The CSV has both balances, so it adds up by itself. Text that a spreadsheet would run as a formula is made harmless.
- It is not a tax invoice.

A limit counts a charge in the month its hold began. The statement shows it in the
month it was booked. The two can differ for a request at midnight on the last day.

## Support

A lookup gives the time, project, network, read, result, advice and charge. It never
gives the key, the address asked about or the answer. An ID of another organization
looks like one that does not exist.

## The sandbox page

The gateway, rights check, price code and account code on the page are the real ones.
The blocks, prices and limits are invented. The ledger needs SQLite, so the page has a small copy of it
in memory. `test/history-account.mjs` runs both on the same random steps and
compares every answer, also when more holds end than one call frees.

"Outside this sample" on the page asks the committed rights record. It says "blocked"
for all five networks today. It is asked when the page is built, and the page shows that date.
A right that ends later shows after the next build, so a page that is online needs one on that day.

```bash
node scripts/history-sandbox/check.mjs
```

runs the walk-through at 320 and 1,440 px. Set `CHROMIUM_PATH` if the browser is
somewhere else, and `SITE_DIR` to check a site build.

## What other parts must add

- **Gateway (#1881):** its observer gives the request ID, status and code. Support also
  needs the organization, project, chain, method and ledger keys of the request.
  Until then the page sends one request at a time to know which charge belongs to it.
- **Site:** tables for members, projects, keys and request records. They wait for the migration hold (#82).
- **Site:** sending alerts.

## Open, for the owner

- Whether the page may go online.
- The roles above, and how long request records are kept.
- How old a measurement may be before it counts as stale. The page uses one day as a sample.
- Price of a credit, tax, and who issues invoices.

**Undo:** set `history_sandbox: false`, or revert the change. Nothing else uses it.
