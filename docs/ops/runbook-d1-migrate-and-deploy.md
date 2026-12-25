# Runbook A: apply migration 0053 to production D1, then deploy

> **Refreshed 2026-12-25 for `main` at `bab31889` (69 files).** **No release
> can be deployed until step 6 is done:** since DeFiScoring/website#1519,
> `deploy.yml` uploads nothing without a reviewed `release/d1-evidence.json`.
>
> Until step 4
> is done, the Worker on `main` cannot claim an alert on the last recorded
> production schema, so scheduled alerts are deferred and **not sent**
> (`0040_alert_store.sql` adds the columns the claim writes;
> `test/production-schema-routes.mjs` shows it, and shows the deferred alert
> going out once the files are applied). Admin changes that must write an
> audit row are refused for the same reason (`0028`, `0030`).

**Who runs it:** the designated owner. **Issues:** DeFiScoring/website#235
(review queue), DeFiScoring/website#82 (schema readiness),
DeFiScoring/website#126 (production state). Prepared 2026-12-19; no run is
recorded.

## Why "0053" means "everything pending"

`migrations/0053_review_queue.sql` creates `review_queue_items` and
`review_queue_history` (plus their indexes and three guard triggers). Until
those tables exist, the daily `review-queue` job (`17 3 * * *`) records
`skipped` with `review_queue_tables_missing` and writes nothing
(`worker/lib/review-queue-producers.js`).

`wrangler d1 migrations apply` has no "apply one file" option. It applies
**every** unrecorded file in `migrations/`, in file-name order. The last
read of production (2026-12-16, ledger unchanged on 2026-12-25, read-only, DeFiScoring/website#951 and the
2026-12-16 comment on DeFiScoring/website#82) found:

- the ledger (`d1_migrations`) holds `0001`–`0013`, then `0015`;
- `stripe_events` exists, made by hand; its definition equals
  `0014_stripe_events.sql`, but `0014` is not recorded.

Against `main` at `bab31889` (69 files) that leaves **55 files pending**:
`0014`, `0016`–`0050`, `0053`–`0056`, `0058`–`0067`, `0069`, `0070`, `0072`, `0074`, `0078`.
This runbook reconciles `0014` by hand (the owner's 2026-12-16 decision) and
applies the other 54 in one `migrate:remote`. Recording `0053` by hand without
running the earlier files is possible, but it is a second hand-written ledger
row and it leaves the other files unapplied, so this runbook does not do it.

Every merged migration changes this list. **Merge no pull request with a
migration between step 1 and the deploy in step 7**; one that lands in
between makes the evidence `pending`, and the deploy is refused.

## Preconditions

- [ ] `wrangler login` (or an API token in the shell) with D1 edit rights on
      the production account. Not the CI deploy token.
- [ ] A clean checkout of the `main` commit that will be deployed. Record
      `git rev-parse HEAD`.
- [ ] `node scripts/release-schema-gate.mjs` (no arguments) prints the same
      file count as `ls migrations | wc -l` (69 on `bab31889`).
- [ ] No deploy is running: Actions → "Deploy to Cloudflare" has no run in
      progress, so nothing activates a new Worker version mid-migration.
- [ ] A quiet window. If you have to roll back with Time Travel, every write
      made after the bookmark (sign-ins, alerts, deliveries) is lost.
- [ ] Old-Worker-on-new-schema compatibility: the Worker serving now runs
      against the new tables until the deploy in step 7. That pairing is
      tested by `test/worker-schema-compat.mjs`, a step of the Tests workflow.
      Confirm it is green on the commit you deploy, and do steps 5 to 7
      straight after step 4.

## 1. Before: read-only checks (owner)

```bash
git rev-parse HEAD
npx wrangler --version
npx wrangler d1 migrations list defi_health --remote
```

Expect 55 unapplied files, the first being `0014_stripe_events.sql`. If the
list differs from the one above, **stop**: production changed after
2026-12-16. Re-take the inventory before going on.

Take the readiness dump: the three `SELECT`s in `DUMP_SQL`
(`scripts/schema-readiness.mjs`). It reads names and column types, no row
data. Define this once, in the checkout; steps 1 and 5 use it:

```bash
take_dump() {
  for q in migrations columns objects; do
    npx wrangler d1 execute defi_health --remote --json --command "$(node --input-type=module -e "import { DUMP_SQL } from './scripts/schema-readiness.mjs'; console.log(DUMP_SQL['$q'])")" > "$1-$q.json" || return 1
  done
  node -e 'const p=process.argv[1],r=(q)=>JSON.parse(require("fs").readFileSync(p+"-"+q+".json","utf8"))[0].results; console.log(JSON.stringify({migrations:r("migrations").map((x)=>x.name),columns:r("columns"),objects:r("objects")}))' "$1" > "$1-dump.json"
}
```

```bash
take_dump ../before && node scripts/schema-readiness.mjs --dump ../before-dump.json
```

Expect `drift`, one item: `unexpected-table: stripe_events …`. Any other
drift item: **stop**.

Keep the dump files outside the repository. They hold no row data, but do not
commit them.

## 2. Back up (owner)

```bash
npx wrangler d1 time-travel info defi_health --json
```

Record the `bookmark` and the time. This is the rollback point. Optionally
also take a file copy (the database is unavailable to the Worker while an
export runs, so keep it short or skip it):

```bash
npx wrangler d1 export defi_health --remote --output "$HOME/defi_health-$(date -u +%Y%m%dT%H%M%SZ).sql"
```

The export holds user data. Never commit it or attach it to an issue.

## 3. Reconcile `0014` (owner, the one hand-written ledger row)

From DeFiScoring/website#951 (owner decision 2026-12-16). Re-check, read-only:

```bash
npx wrangler d1 execute defi_health --remote --json --command "SELECT sql FROM sqlite_master WHERE name = 'stripe_events'"
npx wrangler d1 execute defi_health --remote --json --command "SELECT id, name FROM d1_migrations WHERE name = '0014_stripe_events.sql'"
```

Expect the `stripe_events` definition from `0014_stripe_events.sql` and no
ledger row. Then the write:

```bash
npx wrangler d1 execute defi_health --remote --command "INSERT INTO d1_migrations (name) SELECT '0014_stripe_events.sql' WHERE NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name = '0014_stripe_events.sql')"
```

Check: `npx wrangler d1 migrations list defi_health --remote` now shows 54
files, starting at `0016_job_state.sql`.

## 4. Apply (owner)

```bash
npm run migrate:remote
```

This is `wrangler d1 migrations apply defi_health --remote`. Wrangler lists
the 54 files and asks for confirmation. Read the list: it must be exactly
`0016`–`0050`, `0053`–`0056`, `0058`–`0067`, `0070`, `0072`, `0074`, `0078`. Do not pass `--force`.
Do not run `migrate:local`: its output looks the same and it changes nothing
in production.

If a file fails, wrangler stops at that file. Files before it stay applied
and recorded. Go to **Rollback**.

## 5. After: read-only checks (owner)

```bash
npx wrangler d1 migrations list defi_health --remote
```

Expect "No migrations to apply" (wording varies by version).

```bash
npx wrangler d1 execute defi_health --remote --json --command "SELECT type, name FROM sqlite_master WHERE name LIKE 'review_queue%' ORDER BY type, name"
```

Expect 2 tables (`review_queue_items`, `review_queue_history`), 4 indexes
(`review_queue_items_one_active_cause`, `review_queue_items_by_cause`,
`review_queue_items_by_state`, `review_queue_history_by_ref`) and 3 triggers
(`review_queue_history_no_update`, `review_queue_history_no_delete`,
`review_queue_items_no_delete`), plus SQLite's automatic indexes.

Take the dump again:

```bash
take_dump ../after && node scripts/schema-readiness.mjs --dump ../after-dump.json
```

Expect `ready`. Anything else: **stop**, and do not write the evidence.

## 6. Write the evidence and merge it (owner)

From the same checkout, within the same hour. Without `--taken-at` the
capture time is now; the evidence is valid for 7 days
(`docs/release-publisher.md` §7).

```bash
mkdir -p release && node scripts/schema-readiness.mjs --dump ../after-dump.json --emit-manifest release/d1-evidence.json --database-id "$(node -e 'console.log(require("fs").readFileSync("wrangler.jsonc","utf8").match(/"binding": *"HEALTH_DB"[^}]*?"database_id": *"([^"]+)"/)[1])')"
```

```bash
node scripts/release-schema-gate.mjs --manifest release/d1-evidence.json --max-age-hours 168 --require
```

Expect `ready`. Open a pull request with only `release/d1-evidence.json`,
review it and merge it.

## 7. Deploy (owner)

Merging the evidence starts the deploy: a normal, verified release of `main`.
If it does not, use Actions → "Deploy to Cloudflare" → Run workflow → branch
`main`, `verify_only` unchecked.

Checks after the run:

- the run's jobs `test`, `build`, `candidate`, `upload`, `verify` and
  `release-record` all succeed, and the release record's end state is
  `published-verified`;
- the `candidate` log shows the schema state `ready`;
- next day, after 03:17 UTC, read-only:

```bash
npx wrangler d1 execute defi_health --remote --json --command "SELECT job, outcome, detail, started_at FROM job_runs WHERE job = 'review-queue' ORDER BY started_at DESC LIMIT 3"
```

The outcome must no longer be `skipped` with `review_queue_tables_missing`.

## Evidence to capture

Post on DeFiScoring/website#235 and DeFiScoring/website#82 (no ids, no row
data):

- checkout commit and wrangler version;
- `migrations list` output before (55), after step 3 (54) and after step 4
  (none);
- the readiness verdict before (`drift`, `stripe_events` only) and after
  (`ready`), and the gate's result for the evidence file;
- the time of the Time Travel bookmark (not the bookmark itself, if you
  prefer to keep it private);
- the `review_queue%` object list;
- the deploy run id, its end state and the Worker version id;
- the first `review-queue` `job_runs` row after the deploy.

## Rollback

| Failure | Action |
|---|---|
| Step 1 or 3 shows something unexpected | Stop. Nothing was written (step 3's `INSERT` is guarded by `NOT EXISTS`). |
| Step 3 written, step 4 not started | Leave it. The `0014` row matches the table that exists; it is the intended state. To undo it anyway: `npx wrangler d1 execute defi_health --remote --command "DELETE FROM d1_migrations WHERE name = '0014_stripe_events.sql'"`. |
| A migration in step 4 fails | Do not re-run blindly. Capture the error. Restore to the step 2 bookmark: `npx wrangler d1 time-travel restore defi_health --bookmark=<bookmark>`. Restore is in place and drops every write after the bookmark. Then re-run step 1 and confirm the list is back to 55: the bookmark is older than step 3, so redo step 3 as well. |
| Migrations applied, the serving Worker misbehaves | Prefer rolling the Worker forward (steps 6 and 7). If that is not possible, restore D1 to the bookmark as above. Do not roll the Worker back to a version older than the schema it needs. The last `published-verified` record names the rollback target. |
| Deploy in step 7 fails | D1 stays migrated. Old code on the new schema keeps running. Fix forward, or roll the Worker back to the previous `published-verified` version. Do not roll D1 back only because a deploy failed. |

Time Travel keeps 30 days on Workers Paid and 7 days on Free
(`docs/architecture/recovery.md`).
