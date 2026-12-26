# Review brief: control, audit and loss evidence storage (#506, #507)

**Status:** waiting for a reviewer, 23 Dec 2026. The owner decided to hold the merge until this review is done.
**Why now:** a migration cannot be edited once it is on `main`. Until then these two can still change.
**Result:** not recorded. The reviewer fills in the last section.

## What to review

| File | Holds |
|---|---|
| `migrations/0051_deployment_evidence.sql` | Protocol deployments, control observations, audit records |
| `migrations/0052_loss_events.sql` | External loss events with their subjects, sources, taxonomy and reviews |
| `worker/lib/deployment-evidence-d1.js`, `worker/lib/loss-events-d1.js` | The only code that writes them |
| `worker/lib/evidence-rows.js` | The shared insert helper and its table list |

The contracts are `docs/data-contracts/deployment-evidence.md` and `docs/data-contracts/loss-events.md`.

Nothing writes to these tables yet, and no page, API route or score reads them. The `review-queue` job reads
loss-event reviews to find overdue ones. The tables start empty apart from the loss taxonomy.

## Rules the tables should enforce

Try to break each one with direct SQL, not only through the store.

1. Rows are never deleted or replaced, including by `INSERT OR REPLACE`.
2. A deployment or audit row can only be closed. No other column changes, and a closed row stays closed.
3. One row is open per deployment, and per protocol and report.
4. Rows for one deployment or report never overlap in time, and a retired deployment is not revived by older evidence.
5. A loss-event revision is complete when written and cannot be added to afterwards.
6. A loss figure always has a method and a source confidence.
7. `none` (checked, absent) and `unknown` (not checked) stay separate.
8. A read as of a date returns only what was recorded by that date.

## Questions for the security reviewer

- Are all values bound as parameters? Table and column names are built into the SQL text; the names come from code, and the insert helper has a fixed table list.
- Could a stored field hold an undisclosed finding about a live contract? Audit scope, evidence locators and timeline text are free text. Such findings belong in private reporting (#127), and the tables do not check for them.
- `reviewer` and `recorded_by` are free text. Should they be limited to role ids, so no personal name is stored?

## Questions for the independent reviewer

- **Audit match after an upgrade.** An audit marked `matches` keeps that mark when the deployment later changes. Its basis date and commit are stored, but nothing updates or flags it. Should the read check it against the current deployment?
- **Formats.** Address case, chain id and text dates are checked by the contract code, not by the tables. Is that enough while the store is the only writer?
- **Registry link.** Protocol ids are checked for shape only. There is no foreign key to the registry.
- **Missing tables.** Signer-independence statements and bug-bounty records are in the contract but have no table. Add them in a later migration, or now?

## Found while preparing this brief

- **Fixed:** evidence dated before a retirement, but received after it, opened a live row for the retired deployment. The store and the table now refuse it.
- **Fixed:** an audit row could be stored with a recorded date before its observed date by direct SQL. The other two tables in 0051 already refused that.

## Run the checks

```bash
node test/deployment-evidence.mjs
node test/loss-events.mjs
node test/evidence-stores-workerd.mjs
```

All fixtures are synthetic. `evidence-stores-workerd` uses a local D1, not production.

## Reviewer's result

| | Security review | Independent review |
|---|---|---|
| Reviewer role | | |
| Commit reviewed | | |
| Date | | |
| Result | | |
| Changes needed before merge | | |
