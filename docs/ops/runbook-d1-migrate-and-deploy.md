# Runbook A: apply migration 0053 to production D1, then deploy

> **Refreshed 2026-12-26 for `main` at `d740b725` (73 files), and rehearsed
> the same day on a local copy with production's schema (see "Rehearsal").** **No release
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
read of production (2026-12-26, read-only; unchanged since DeFiScoring/website#951
and the 2026-12-16 comment on DeFiScoring/website#82) found:

- the ledger (`d1_migrations`) holds `0001`–`0013`, then `0015`;
- `stripe_events` exists, made by hand; its definition equals
  `0014_stripe_events.sql`, but `0014` is not recorded.

Against `main` at `d740b725` (73 files) that leaves **59 files pending**:
`0014`, `0016`–`0056`, `0058`–`0070`, `0072`, `0074`, `0078`, `0089`.
This runbook reconciles `0014` by hand (the owner's 2026-12-16 decision) and
applies the other 58 in one `migrate:remote`. Recording `0053` by hand without
running the earlier files is possible, but it is a second hand-written ledger
row and it leaves the other files unapplied, so this runbook does not do it.

Every merged migration changes this list, so the counts below are for
`d740b725` only. On a later commit, the list `schema-readiness.mjs` prints in
step 1 is the one to compare with.

**Two merge freezes:**

- **From step 1 until the deploy in step 7 has finished: no pull request that
  adds a migration.** One that lands in between makes the evidence `pending`,
  and the deploy is refused. While `.github/migration-hold.json` is on `main`,
  `CI verdict` refuses such a pull request, but a verdict from before the marker
  stays green.
- **From merging the evidence (step 6) until the `upload` job has finished: no
  pull request at all.** The deploy checks that its commit is still the head of
  `main`; any later merge supersedes it and nothing is uploaded. Allow about an
  hour. Most of 2026-12-25's runs on `main` ended this way.

Nothing enforces the second freeze, and the repository allows auto-merge. Before
step 6, check that no open pull request has it on. This prints nothing when none
has:

```bash
gh api "repos/DeFiScoring/website/pulls?state=open&per_page=100" --paginate --jq '.[] | select(.auto_merge) | .number'
```

## Rehearsal

Done on 2026-12-25 against a local D1 (wrangler 4.176.0), starting from
production's ledger and schema and a few made-up rows:

- steps 3 to 6 ran as written; the 54 files applied without an error, in
  under a minute;
- readiness went from `drift` (`stripe_events` only) to `ready`, and
  the deploy gate accepted the evidence;
- the made-up rows were all still there, and no foreign key was broken. The
  one table that is dropped and rebuilt, `alert_deliveries` (`0040`), kept its
  rows; in production it is empty;
- the Worker in production (`f4eb06da`) answers the same on the new schema
  (`node test/worker-schema-compat.mjs --old f4eb06da`).

A second, separate rehearsal the same day covered what can go wrong during
step 4, again on a local D1:

- **cut off part-way:** the apply was killed four times, after 24, 37, 40 and
  67 recorded files. Each time the database was intact, readiness was
  `pending`, and running step 4 again finished to `ready`;
- **a file that fails:** with a broken `0040`, nothing of that file stayed. A
  Stripe event, a plan change, a revoked API key and a marketing opt-out
  written before the second attempt were all kept;
- **the Worker in production on a half-migrated database:** after each of the
  54 files, the 25 tables production already has only gain columns that are
  empty or have a default. None is removed or changes type.

**On 2026-12-26 all of it was done again with 73 files,** after `0051`, `0052`,
`0068` and `0089` had reached `main`. The starting point was production's exact
schema (58 objects), with a made-up row in every table. Undisturbed, killed
three times (after 15, 16 and 18 recorded files) and with a broken `0040`, it
ended each time with 73 recorded, readiness `ready`, unchanged rows and no
broken foreign key. The Worker in production passed 34 of 34 checks on the new
schema. The four new files only create tables of their own.

**Not rehearsed:** the same files, or a cut-off, against a remote D1, which has
its own SQL parser and limits (DeFiScoring/website#595). Step 0 covers the
files.

## Preconditions

- [ ] The commit you check out contains this version of the runbook, not
      `bab31889` itself: before DeFiScoring/website#1622 the dump query fails on
      production, and a committed evidence file breaks the site build.
- [ ] `wrangler login` (or an API token in the shell) with D1 edit rights on
      the production account. Not the CI deploy token.
- [ ] A clean checkout of the `main` commit that will be deployed, after
      `npm ci`. Record `git rev-parse HEAD`.
- [ ] `node scripts/release-schema-gate.mjs` (no arguments) prints the same
      file count as `ls migrations | wc -l` (73 on `d740b725`).
- [ ] The live site has a provider key for whole wallet scans (owner). Open
      `https://defiscoring.com/api/portfolio/_diag?address=<any public address>`
      and look at `ALCHEMY_KEY` and `MORALIS_KEY` under `keys_present`. The
      version you are about to deploy stores no wallet score without
      `ALCHEMY_KEY`, or without `MORALIS_KEY` and the four nodes together
      (`SECRETS.md`, "What a complete wallet scan needs"): history, badges and
      score alerts get nothing new. If neither is set, have the value ready now
      and set it in step 7, **after** the upload. The version that is live
      today can store a too young account age once it has the key.
- [ ] No deploy is running: Actions → "Deploy to Cloudflare" has no run in
      progress, so nothing activates a new Worker version mid-migration.
- [ ] A quiet window. If you have to roll back with Time Travel, every write
      made after the bookmark is lost; "If you restore" below lists what that
      means.
- [ ] Old-Worker-on-new-schema compatibility: the Worker serving now runs
      against the new tables until the deploy in step 7. Check that
      pairing for the commit <https://defiscoring.com/release.json> names (the
      Tests workflow checks other old commits, not this one), and expect every
      check to pass: `node test/worker-schema-compat.mjs --old <that commit>`.
      Do steps 5 to 7 straight after step 4.

## 0. Recommended: rehearse on a throwaway remote database (owner)

Creates an empty D1 database, applies every file to it, and deletes it.
Production is not touched. The config is written outside the checkout and names
only the new database. If `d1 create` offers to edit `wrangler.jsonc`, answer
**no**.

```bash
npx wrangler d1 create defi_health_rehearsal
```

Put the `database_id` it prints in place of `<new id>`:

```bash
node -e 'require("fs").writeFileSync("../rehearsal.json", JSON.stringify({ name: "rehearsal", account_id: require("fs").readFileSync("wrangler.jsonc", "utf8").match(/"account_id": *"([^"]+)"/)[1], compatibility_date: "2026-01-01", d1_databases: [{ binding: "DB", database_name: "defi_health_rehearsal", database_id: process.argv[1], migrations_dir: process.cwd() + "/migrations" }] }))' "<new id>"
```

```bash
npx wrangler d1 migrations apply defi_health_rehearsal --remote -c ../rehearsal.json
```

Expect all 73 files to apply. If one fails, **stop**: it would fail in
production too. Then remove the database.
Wrangler asks first: read the name, it must be `defi_health_rehearsal`.

```bash
npx wrangler d1 delete defi_health_rehearsal
```

## 1. Before: read-only checks (owner)

```bash
git rev-parse HEAD
npx wrangler --version
npx wrangler d1 migrations list defi_health --remote
```

Expect 59 unapplied files, the first being `0014_stripe_events.sql`. If the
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
drift item: **stop**. Its "Pending" list must be the same as the one
`migrations list` printed.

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

Check: `npx wrangler d1 migrations list defi_health --remote` now shows 58
files, starting at `0016_job_state.sql`.

## 4. Apply (owner)

```bash
npm run migrate:remote
```

This is `wrangler d1 migrations apply defi_health --remote`. Wrangler lists
the 58 files and asks for confirmation. Read the list: it must be exactly
`0016`–`0056`, `0058`–`0070`, `0072`, `0074`, `0078`, `0089`. Do not pass `--force`.
Do not run `migrate:local`: its output looks the same and it changes nothing
in production.

If a file fails, wrangler stops at that file. That file leaves nothing behind;
files before it stay applied and recorded, and the site keeps working on them.
Go to **If something fails**. Do not restore by reflex.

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
`review_queue_items_no_delete`): exactly 9 rows.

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

Merging the evidence starts the deploy: a normal, verified release of `main`,
with everything merged since the last upload (`f4eb06da`, 2026-12-25 10:05 UTC).
Keep `main` frozen until `upload` has finished. If the run ends without an
upload because a later merge superseded it, the later run takes over. If no run
starts, use Actions → "Deploy to Cloudflare" → Run workflow → branch
`main`, `verify_only` unchecked.

If the preconditions asked for a provider key, set it as soon as
the `upload` job has finished: part C of `docs/smoke-checklist.md`. Such a
change serves at once, without a further deploy.

Checks after the run:

- the run's jobs `test`, `build`, `candidate`, `upload`, `verify` and
  `release-record` all succeed, and the release record's end state is
  `published-verified`;
- the `candidate` log shows the schema state `ready`;
- with the key set, `https://defiscoring.com/api/wallet-score?wallet=<any public
  address with transactions>` answers without `chainsUnread` under
  `account_age`. This is the first live check of `ALCHEMY_KEY` as the second
  source for the account age. If Optimism and Base stay listed, its plan or
  settings do not include them: scores are still stored, and those ages are
  lower bounds;
- a watcher may get one score alert about a wallet whose last stored age was too
  young. That is a correction of our number, not an event in the wallet;
- next day, after 03:17 UTC, read-only:

```bash
npx wrangler d1 execute defi_health --remote --json --command "SELECT job, outcome, detail, started_at FROM job_runs WHERE job = 'review-queue' ORDER BY started_at DESC LIMIT 3"
```

The outcome must no longer be `skipped` with `review_queue_tables_missing`.

## Evidence to capture

Post on DeFiScoring/website#235 and DeFiScoring/website#82 (no ids, no row
data):

- checkout commit and wrangler version;
- `migrations list` output before (59), after step 3 (58) and after step 4
  (none);
- the readiness verdict before (`drift`, `stripe_events` only) and after
  (`ready`), and the gate's result for the evidence file;
- the time of the Time Travel bookmark (not the bookmark itself, if you
  prefer to keep it private);
- the `review_queue%` object list;
- the deploy run id, its end state and the Worker version id;
- the first `review-queue` `job_runs` row after the deploy.

## If something fails

| Failure | Action |
|---|---|
| Step 1 or 3 shows something unexpected | Stop. Nothing was written (step 3's `INSERT` is guarded by `NOT EXISTS`). |
| Step 3 written, step 4 not started | Leave it. The `0014` row matches the table that exists; it is the intended state. To undo it anyway: `npx wrangler d1 execute defi_health --remote --command "DELETE FROM d1_migrations WHERE name = '0014_stripe_events.sql'"`. |
| A migration in step 4 fails | Do not restore, and do not re-run blindly. Capture the error. Run `npx wrangler d1 migrations list defi_health --remote` and take the step 1 dump again. **`pending`, with the failing file first:** leave D1 as it is; fix the cause in a reviewed change to that file (it is not recorded anywhere yet), then do step 4 again. **The failing file is no longer listed** (possible after a timeout or lost connection): it was applied; check for `pending`, then do step 4 again. **`drift`:** stop and follow "When `migrate:remote` failed" in `docs/release-publisher.md` §7. |
| Migrations applied, the serving Worker misbehaves | Roll the Worker forward (steps 6 and 7). Do not roll the Worker back to a version older than the schema it needs. The last `published-verified` record names the rollback target. Restore D1 only if data was damaged. |
| Deploy in step 7 fails | D1 stays migrated. Old code on the new schema keeps running. Fix forward, or roll the Worker back to the previous `published-verified` version. Do not roll D1 back only because a deploy failed. |

### If you restore

Only for damaged data. A restore is in place, covers the whole database and
drops every write after the bookmark, not only the migrations:

- plan changes from Stripe that were already acknowledged (Stripe does not
  send those again by itself);
- sign-outs, revoked API keys and unlinked wallets or identities, which come
  back to life;
- deleted chatbot leads and marketing opt-outs, which also come back;
- records of alerts already sent, so an alert can be sent twice.

1. Stop any running deploy and keep `main` frozen.
2. **Take back the evidence first.** The deploy gate reads only the committed
   file and cannot see a restore. If `release/d1-evidence.json` is merged,
   merge its removal; if not, close the pull request. Delete
   `../after-dump.json`.
3. Take a file copy (the export in step 2), so the lost writes can be looked up.
4. `npx wrangler d1 time-travel restore defi_health --bookmark=<bookmark>`.
   Record the previous bookmark it prints: that is how to undo the restore.
5. In the Stripe dashboard, resend the events since the bookmark. Re-apply the
   revocations, deletions and opt-outs from the file copy.
6. Start again from step 1. The bookmark is older than step 3, so the list is
   back to 59 and step 3 is needed again.

Time Travel keeps 30 days on Workers Paid and 7 days on Free
(`docs/architecture/recovery.md`).
