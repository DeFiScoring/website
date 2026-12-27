## Unreleased — Nightly deletes and daily reads work in blocks, and a test lists every full table scan (#1732)

- The nightly retention job deletes at most 5,000 rows per statement and 100,000 per table and run. `remaining` in its summary names the tables with work left for the next night. What is deleted, and after how many days, is unchanged.
- The daily review-queue job reads only the items of the causes it is about to raise. It used to read the whole queue. The history is read in pages.
- The admin model view reads the newest 5,000 rows of each evidence table and says when a list was cut. A canary whose evidence was cut is never shown as free of refusals.
- `test/query-plans.mjs` plans every SQL statement of the deployed code. A full scan must be on its list, with a reason and an issue; an entry that no longer matches fails too. The list names the tables that still need an index.
- Signing in finds a returning account through the index. The lookup that ignores letter case, and reads every account, runs only when nothing is found, so an account stored in mixed case still signs in as before. A first sign-in still needs it.
- Not in this change: the indexes, which need a migration.
- `npm test` now runs the check of the query plans. A new statement that reads a whole table needs a reason on the list.
