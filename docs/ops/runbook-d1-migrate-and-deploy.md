# Runbook A: apply migration 0053 to production D1, then deploy

> **Refreshed 2026-12-23 for `main` at `aed0ebd7` (57 files).** Until step 4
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
read of production (2026-12-16, unchanged on 2026-12-23, read-only, DeFiScoring/website#951 and the
2026-12-16 comment on DeFiScoring/website#82) found:

- the ledger (`d1_migrations`) holds `0001`–`0013`, then `0015`;
- `stripe_events` exists, made by hand; its definition equals
  `0014_stripe_events.sql`, but `0014` is not recorded.

Against `main` at `aed0ebd7` (57 files) that leaves **43 files pending**:
`0014`, `0016`–`0045`, `0048`, `0053`–`0056`, `0058`–`0064`. This runbook
reconciles `0014` by hand (the owner's 2026-12-16 decision) and applies the
other 42 in one `migrate:remote`. Recording `0053` by hand without running
the earlier files is possible, but it is a second hand-written ledger row and
it leaves 41 files unapplied, so this runbook does not do it.

## Preconditions

- [ ] `wrangler login` (or an API token in the shell) with D1 edit rights on
      the production account. Not the CI deploy token.
- [ ] A clean checkout of the `main` commit that will be deployed. Record
      `git rev-parse HEAD`.
- [ ] `node scripts/release-schema-gate.mjs` (no arguments) prints the same
      file count as `ls migrations | wc -l` (57 on `aed0ebd7`).
- [ ] No deploy is running: Actions → "Deploy to Cloudflare" has no run in
      progress, so nothing activates a new Worker version mid-migration.
- [ ] A quiet window. If you have to roll back with Time Travel, every write
      made after the bookmark (sign-ins, alerts, deliveries) is lost.
- [ ] Old-Worker-on-new-schema compatibility: the Worker serving now runs
      against the new tables until the deploy in step 6. That pairing is
      tested by `test/worker-schema-compat.mjs`, a step of the Tests workflow.
      Confirm it is green on the commit you deploy, and do step 6 straight
      after step 4.

## 1. Before: read-only checks (owner)

```bash
git rev-parse HEAD
npx wrangler --version
npx wrangler d1 migrations list defi_health --remote
```

Expect 43 unapplied files, the first being `0014_stripe_events.sql`. If the
list differs from the one above, **stop**: production changed after
2026-12-16. Re-take the inventory before going on.

Take the readiness dump (two `SELECT`s; `DUMP_SQL` in
`scripts/schema-readiness.mjs`):

```bash
npx wrangler d1 execute defi_health --remote --json --command "SELECT name FROM d1_migrations ORDER BY id" > before-migrations.json
npx wrangler d1 execute defi_health --remote --json --command "SELECT m.name AS tbl, p.name AS col, p.type AS type, p.\"notnull\" AS not_null, p.pk AS pk FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY m.name, p.cid" > before-columns.json
node -e 'const r=(f)=>JSON.parse(require("fs").readFileSync(f,"utf8"))[0].results; console.log(JSON.stringify({migrations:r("before-migrations.json").map(x=>x.name),columns:r("before-columns.json")}))' > before-dump.json
node scripts/schema-readiness.mjs --dump before-dump.json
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

Check: `npx wrangler d1 migrations list defi_health --remote` now shows 42
files, starting at `0016_job_state.sql`.

## 4. Apply (owner)

```bash
npm run migrate:remote
```

This is `wrangler d1 migrations apply defi_health --remote`. Wrangler lists
the 42 files and asks for confirmation. Read the list: it must be exactly
`0016`–`0045`, `0048`, `0053`–`0056`, `0058`–`0064`. Do not pass `--force`.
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

Take the dump again as in step 1 (`after-*.json`), then:

```bash
node scripts/schema-readiness.mjs --dump after-dump.json
node scripts/release-schema-gate.mjs --suggest after-dump.json
```

Expect readiness `ready` and the suggested attestation
`0001-0045,0048,0053-0056,0058-0064` with `"pending": []`. That value is the
input to runbook C. If the suggestion differs, use the printed value, not the
one written here.

## 6. Deploy (owner)

The Worker on `main` already contains the review-queue producer, so this
deploy only needs to be a normal, verified release of `main`:

- either merge the next PR to `main`, or
- Actions → "Deploy to Cloudflare" → Run workflow → branch `main`,
  `verify_only` unchecked (CLI: `gh workflow run deploy.yml --repo DeFiScoring/website --ref main`).

Do runbook C (set the variable) **before** this deploy if you can. Then the
`candidate` job reports `✅ D1 schema ready` instead of `unattested`.

Checks after the run:

- the run's jobs `test`, `build`, `candidate`, `upload`, `verify` and
  `release-record` all succeed, and the release record's end state is
  `published-verified`;
- the `candidate` log shows the schema state (`ready` once C is done);
- next day, after 03:17 UTC, read-only:

```bash
npx wrangler d1 execute defi_health --remote --json --command "SELECT job, outcome, detail, started_at FROM job_runs WHERE job = 'review-queue' ORDER BY started_at DESC LIMIT 3"
```

The outcome must no longer be `skipped` with `review_queue_tables_missing`.

## Evidence to capture

Post on DeFiScoring/website#235 and DeFiScoring/website#82 (no ids, no row
data):

- checkout commit and wrangler version;
- `migrations list` output before (43), after step 3 (42) and after step 4
  (none);
- the readiness verdict before (`drift`, `stripe_events` only) and after
  (`ready`), and the `--suggest` output;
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
| A migration in step 4 fails | Do not re-run blindly. Capture the error. Restore to the step 2 bookmark: `npx wrangler d1 time-travel restore defi_health --bookmark=<bookmark>`. Restore is in place and drops every write after the bookmark. Then re-run step 1 and confirm the list is back to 43. |
| Migrations applied, the serving Worker misbehaves | Prefer rolling the Worker forward (step 6). If that is not possible, restore D1 to the bookmark as above. Do not roll the Worker back to a version older than the schema it needs. The last `published-verified` record names the rollback target. |
| Deploy in step 6 fails | D1 stays migrated. Old code on the new schema keeps running. Fix forward, or roll the Worker back to the previous `published-verified` version. Do not roll D1 back only because a deploy failed. |

Time Travel keeps 30 days on Workers Paid and 7 days on Free
(`docs/architecture/recovery.md`).
