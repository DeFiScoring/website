# Regressions in the local Cloudflare runtime (workerd)

`npm test` runs the Worker in Node, against a node:sqlite D1 shim (`test/d1.mjs`) and a Map-backed KV. These suites run the **same Worker in workerd** instead. Some behaviour only exists in the Cloudflare runtime; these suites pin it.

Everything here is credential-free and offline:

- **Config.** A derived, local-only wrangler config is written to a temp directory. It has no `account_id`, routes, AI binding or build command, and uses local binding IDs. The production `wrangler.jsonc` is read but never used as is.
- **Bundle.** The Worker is bundled by `wrangler deploy --dry-run`, the same offline step as the #131 gate.
- **Runtime.** The bundle runs in the lockfile's Miniflare, with in-memory or temp-dir D1 and KV. The harness answers every outbound `fetch` with 503 and records it.
- **Nothing remote.** No remote D1 command is run, nothing is deployed, and no provider is called. Miniflare's own start-up fetch of `https://workers.cloudflare.com/cf.json` (used to fill `request.cf`) is turned off with `cf: false` (`OFFLINE_RUNTIME_OPTIONS` in `scripts/workerd-harness.mjs`), so `request.cf` is Miniflare's built-in placeholder. Before this, every start made that request, with a 3 s timeout. `test/workerd-evidence.mjs` checks that no such request is made, against a control run that does make it. wrangler's local D1 commands (`d1 migrations apply --local`, `d1 execute --local`) start their own Miniflare, so the harness runs them with `CLOUDFLARE_CF_FETCH_ENABLED=false`. Before that, one full run tried to reach `workers.cloudflare.com` 54 times from group A alone. Group A runs one `d1 execute --local` with its proxy pointed at a local trap and checks that no connection is made.

## Commands

```bash
npm ci
```
```bash
node test/workerd-runtime.mjs                     # all seven groups: A, N, R, B, C, D, M (in that order), ~2 min
node test/workerd-runtime.mjs --json out.json     # the same, with the report written to out.json
```
```bash
node test/workerd-runtime.mjs --only B,D          # some groups; an unknown or empty value exits 2
node test/workerd-runtime.mjs --only N            # negative fixtures only
node test/workerd-evidence.mjs                    # evidence store (#196) on workerd D1 + R2, with a cold restart
node test/workerd-runtime.mjs --only M            # d1_statements metering contract on workerd D1
node test/workerd-runtime.mjs --only R            # binding contract and refusal when a binding is missing (no workerd start)
```
```bash
node test/workerd-runtime.mjs --self-test         # the detectors and the report can fail; no runtime
node test/workerd-runtime.mjs --only R --fault R  # throws inside a group, to see the crash report (exit 1)
```
```bash
npm run build && node test/workerd-flow.cjs   # keyboard flow, desktop + 390 px, ~15 s
node test/workerd-flow.cjs --now 2027-01-02T23:59:59Z    # seed and check the export for another "now" (UTC instant)
node test/workerd-flow-util.mjs                          # the flow's dates and the export cutoff, offline (in npm test)
```
```bash
node scripts/workerd-harness.mjs serve --site _site      # click through it yourself on 127.0.0.1:8788
```

`--json <file>` on either test writes results, timings and findings. When a check fails, its route, status, headers and body (or a screenshot and the URL) go to `$WORKERD_ARTIFACTS`, a temp dir by default. Nothing is written when every check passes.

### The report of `test/workerd-runtime.mjs`

- **Group status.** Each group ends as `passed`, `failed` (a check failed, or the group recorded no check), `crashed` (it threw) or `not_run`. A crash is that group's result: its error is kept, the checks it recorded first are kept, and the later groups still run.
- **Exit code.** 0 only when every requested group is `passed`. A default run requests all seven, so it passes only if A, N, R, B, C, D and M each report `passed`. 1 otherwise. 2 for an unknown or empty `--only` value or an unknown argument, before anything runs; the message names the valid groups.
- **Summary.** Always printed, also after a crash: one `groups:` line with each group's status and check count, then `workerd-runtime: n/m passed`. A crashed or missing group counts as one failed check in `n/m`.
- **JSON.** `{ requested, executed, complete, groups, results, timings, findings }`. `groups` maps each id to `{ status, checks, failed, known, error, ms }`; each entry of `results` names its group. The file is written before the first group and again after every group, with `complete: false` until the summary. A run that is killed leaves the groups it finished on disk, and the group it was in as `running`.

## What each group pins

| Group | What | How |
|---|---|---|
| A | Local D1 migrations on **populated** data | The real `wrangler d1 migrations apply --local` to 0016, then `wrangler d1 execute --local --file test/fixtures/workerd/populated-0016.sql`, then the remaining migrations. Afterwards: no table gained or lost rows, `PRAGMA quick_check` is ok, `foreign_key_check` is clean, and the edge rows are unchanged. |
| N | Negative fixtures | `test/fixtures/workerd/negative/`. A 6-term compound SELECT must be refused, and a migration that silently drops rows must be reported. |
| B | Static response vs API fallback | `/`, `/assets/*`, an unknown page, real API routes, an unknown `/api/*` (GET and POST) and an `OPTIONS` preflight, all through the real assets binding (`run_worker_first`, SPA not-found). |
| C | Cron and replay with missing provider data | Every cron in `wrangler.jsonc`, then the same tick again. No secrets, and every outbound request fails. Checked: no job throws; no score or alert is written from missing data; only known provider hosts are called; the replay changes no table but `job_runs`; an unknown cron does nothing. `job_runs` is compared with a stated expectation before the first tick, after it and after the replay (see below). |
| D | Binding semantics | Probes run on workerd and on the shim, reported as a parity table. A real-KV rate limit trips at its limit. KV TTLs under 60 s are checked statically: every literal `expirationTtl` below 60 in `worker/index.js` and in the regular `.js` files under `worker/lib` and `worker/handlers`, at any depth, must be in an `env.<BINDING>.put(` call on a binding production does not have. A TTL given as a named constant or a computed value is not seen by this scan. |
| evidence | #196 store on real bindings (`test/workerd-evidence.mjs`) | Runs the production `worker/lib/evidence-store.js` + `evidence-runtime.js` against workerd's D1 and R2, persisted with `resourcePersistencePath`. Covers: an R2 create followed by a failed manifest write (unavailable, then a retry with no second object write); different bytes at a content key are never replaced (the real R2 conditional put is refused) and the store refuses the write as `write_failed` / `object_mismatch` with no manifest row, so the read is `missing` and the publication is `unavailable`; an object stored and then overwritten through the raw R2 binding reads as `tampered` and its bytes are never returned; a cold restart keeps class, state, tombstone and bytes; an in-order replay of an out-of-order first pass writes nothing. |
| R | Binding contract | `bindingContract()` in `scripts/workerd-harness.mjs` compares the local config with `wrangler.jsonc`. Every production binding (assets, KV, D1, vars) must exist locally under the same name, except `AI`, which is remote-only and listed with its reason. No account id, route, `workers_dev`, or production KV/D1 id may appear locally. `start()` refuses with `HarnessBlocked` (`status: "blocked"`, naming the binding) before workerd starts, instead of failing later inside a handler. |
| M | Load-test metering (`d1_statements`) | `scripts/loadtest/metering-contract.mjs` wraps D1 in workerd with `scripts/loadtest/metering.mjs`. The same cases also run on the shim in `test/loadtest.mjs`: a two-statement batch counts 2; `prepare`/`bind` count 0; a bound statement counts on each execution; mixed bind and batch are not double-counted; direct `run`/`all`/`first` count once per call; a bound batch counts one per statement; a failed, rolled-back batch counts every statement it requested and surfaces the binding's own constraint error; an empty batch counts 0 (both workerd and the shim throw `No SQL statements detected`); `exec` counts 1. Counts and throws are compared case by case with the shim. Group M also checks D1's limits on both sides: 100 bound parameters are accepted, 101 are refused (`too many SQL variables`), and an empty batch is refused. `test/d1.mjs` enforces the same limits, so an unbounded `IN (?, …)` list fails in `npm test` instead of first in production. |
| flow | discover → inspect → compare → export | Keyboard only, on `_site` served by the real Worker, at 1280×800 and 390×844. Compare: Tab and Space pick two assets on `/research/`, Tab to the tray's "Compare 2 assets", Enter; `/research/compare/` must show both, in the order picked. Export: see "The export day in the keyboard flow". The unchanged `test/account-login-ui.cjs` also runs against the workerd-served site. |

### `job_runs` in group C

Every cron writes one `job_runs` row per job it starts, closed when the job returns (#142, #148). The harness states what each job records with no secrets and every provider unreachable (`CRON_RUNS` in the test) and fails when a cron records no run, a second run, another outcome or trigger, leaves a run open, or records a scheduled time other than the tick's. A cron added to `wrangler.jsonc` without a stated expectation also fails.

| Cron | Job | First tick | Replay | Why |
|---|---|---|---|---|
| `17 3 * * *` | `retention-prune` | `ok` | `ok` | Needs only D1. |
| `17 3 * * *` | `sanctions-refresh` | `skipped` | `skipped` | No feed URL is configured without secrets. |
| `17 3 * * *` | `report-drafts` | `skipped` | `skipped` | The `report_sync` switch is off. |
| `17 3 * * *` | `report-retention` | `skipped` | `skipped` | `REPORT_RECORDS_ENABLED` is not set. |
| `17 3 * * *` | `reconcile-registry` | `skipped` | `skipped` | `RECONCILE_ENABLED` is not set. |
| `17 3 * * *` | `evaluate-inclusion` | `skipped` | `skipped` | `INCLUSION_JOB_ENABLED` is not set. |
| `*/5 * * * *` | `alert-scan` | `ok` | `ok` | The scan completes; no rule fires from missing data. |
| `*/15 * * * *` | `rescore` | `failed` | `skipped` | The first tick claims the one due watched wallet. Its score is withheld (`data_unavailable`), which the queue counts as a failed attempt and backs off, so the replay finds nothing due. |
| `*/30 * * * *` | `ingest` | `skipped` | `skipped` | `INGEST_ENABLED` is not set. |

The whole table is also compared at three points:

Both ticks carry one scheduled time: the latest 03:17 UTC at or before the clock, read once at the start of the group. The retention prune cuts at the real clock, so the score the group inserts an hour before the tick stays inside the retention window on any date, and the seeded 2026-01-01 score stays outside it; `--self-test` checks both at several dates.

- **Before the first tick:** the fixture's two rows from 2026-01-01, a finished re-score and an alert scan that was never closed.
- **After the first tick:** the five runs above and the seeded re-score. The daily prune removes the seeded unfinished run (older than the 30-day `job_runs` retention) and keeps the re-score, because a job's latest success is never pruned. No run is open.
- **After the replay:** the same rows plus the replay's five. No run is open.

This pins what main does today. Whether `failed` then `skipped` is the intended record for the re-score job when every provider is down is for the Runtime owner to confirm (#557). If the answer changes the behaviour, `CRON_RUNS` and this table change with it.

## Findings

First recorded at main `727df06`; items 1, 2 and 5 are updated to what the harness reports now.

1. **Migration 0017 did not apply on D1.** It had a 7-term compound SELECT, and D1 allows 5. It is fixed on main (#472): group A applies every migration on populated data. The negative fixture in group N keeps the limit itself pinned.
2. **The offline shim differs from workerd** in 4 of 7 probes (group D), and is the more permissive one in three:

   | Probe | workerd | shim |
   |---|---|---|
   | more than 100 bound parameters | throws | accepts |
   | 6-term compound SELECT | throws | accepts |
   | KV `expirationTtl` under 60 | throws | accepts |
   | an integer above 2^53 | rounded silently | throws |

   `batch()` with a failing statement rolls back the whole batch on both; the shim used to keep the earlier statements. Also: D1 refuses `PRAGMA integrity_check` (`SQLITE_AUTH`); `quick_check` is allowed.
3. **Versioned assets are never cached as immutable.** `withAssetCaching()` (`worker/index.js`) only sets `Cache-Control` when the response has none, on the premise that "the ASSETS binding sets no Cache-Control of its own". In workerd the binding always sends `public, max-age=0, must-revalidate`, so `/assets/*?v=` never gets `max-age=31536000, immutable`. The owner should confirm this against production response headers. Pinned as a known deviation.
4. **Unknown `/api/*` paths return JSON 404s.** Group B checks both GET and POST through the Worker with its real static assets binding (#561).
5. **Every cron records its run in `job_runs`,** and group C asserts the rows (see "`job_runs` in group C"). The re-score job records `failed` on the first tick and `skipped` on the replay when every provider is down; the owner has not yet confirmed that this is the intended record (#557).
6. **The gas cache can never store.** `env.CACHE.put(..., { expirationTtl: 15 })` targets a KV binding that does not exist, and it would throw if one were added with that TTL.

## The export day in the keyboard flow

The flow seeds one `intel_daily_aggregates` row two days before "now" and downloads the CSV from the market-intel page by keyboard. The check reads the file instead of matching a pattern: the header is the handler's nine columns, exactly one data row has the seeded day and chain `ethereum`, and that row carries `total_events` 42, `unique_wallets` 7 and `avg_defi_score` 600. No date is written in the script; it used to accept only a seeded day from 1 to 9 December 2026, so every run from 12 December failed (#565).

- "Now" is read once. `seedDay(now)` in `test/lib/workerd-flow-util.cjs` gives the day; every day is a UTC calendar day.
- `--now <UTC instant>` replaces "now" for the seed and its check only. The Worker cuts the export window from its own clock and the page asks for 30 days, so a `--now` whose seeded day falls before that window exits 2 and runs nothing. A later date is fine.
- Year ends, 28/29 February, month ends and 23:59:59.999Z against 00:00:00Z are covered offline in `test/workerd-flow-util.mjs`, which is in `npm test`: the helper with the clock as an argument, and the real export handler on the D1 shim with the clock stubbed, including the inclusive `?days=` cutoff.
- The browser is `CHROMIUM_PATH` if set, else what `test/browser-harness.cjs` finds. With no browser the script prints one line and exits 1 before the runtime starts.

## Not implemented (named, not failed)

- **Account export download by keyboard:** it needs a signed session in the browser. The local browser session is #566. Its API is covered by `test/dsar.mjs`.

## Baseline (this container, Node 22, workerd 1.20261207.1)

| Step | ms |
|---|---|
| dry-run bundle | ~900–1,600 |
| Miniflare start | ~600–1,100 |
| in-runtime migrations + seed | ~1,400 |
| CLI migrate 0001–0016 | ~11,000 |
| CLI migrate rest (0017 onwards, 16 files) | ~12,000 |
| 4 crons, one tick | ~50 |
| replay | ~25 |
| keyboard flow, both viewports, incl. start | ~12,000 |

The harness rows are from default runs of `node test/workerd-runtime.mjs` at the #557 repair (68 checks, about 2 minutes in all); where two runs differed, the range is given. The CLI steps grow with the number of migrations. The keyboard-flow row was recorded at `727df06` and has not been re-timed.

## CI

`node test/workerd-flow.cjs` runs in the site/browser job of `tests.yml`, after the site build and `npx playwright install --with-deps chromium` (#565). Its offline part, `test/workerd-flow-util.mjs`, is in `test/run.mjs`.

The other suites here are **not** in `test/run.mjs` or any workflow. Wiring them is for S02/S03 (#200). The suggested shape:
- `node test/workerd-runtime.mjs --self-test`, then `node test/workerd-runtime.mjs --json <file>` in the worker job, keeping the JSON file as an artifact also when the step fails. It needs only `npm ci`.

## Local behaviour vs Cloudflare documentation (read 2026-12-13)

These are the runtime behaviours the suites rely on, checked against developers.cloudflare.com. Where the docs say nothing, the local result is the only evidence, and it is marked that way.

| Behaviour the suites rely on | workerd locally | Documentation | Status |
|---|---|---|---|
| D1 `batch()` is one transaction; a failing statement rolls back the whole batch | yes (group D) | "D1 runs the statements in order in one SQLite transaction and commits them together. If a statement fails or D1 cannot commit the transaction, none of the changes in the batch take effect." ([D1 Database API](https://developers.cloudflare.com/d1/worker-api/d1-database/)) | documented, matches |
| D1 bound parameters per query | over 100 throws (group D) | "Maximum bound parameters per query: 100" ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)) | documented, matches |
| D1 compound `SELECT` terms | over 5 throws (0017 fix, group N) | "Maximum `SELECT` terms in a compound statement (`UNION`, `UNION ALL`, `INTERSECT`, or `EXCEPT`): 5" (D1 limits) | documented, matches |
| D1 `batch([])` | throws `D1_ERROR: No SQL statements detected.` (group M) | The `batch()` reference says nothing about an empty array. [Debug D1](https://developers.cloudflare.com/d1/observability/debug-d1/#error-list) lists "`No SQL statements detected.` The input query does not contain any SQL statements." A Cloudflare maintainer says local D1 returns that message for a comment-only batch "as D1 in production does" ([workers-sdk#16686](https://github.com/cloudflare/workers-sdk/pull/16686)). | **Strongly indicated, not confirmed** for a literal `[]`: no production reproduction. The meter counts 0 either way. |
| KV `expirationTtl` minimum | under 60 throws (group D) | "The minimum value is 60." ([KV write](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)) | documented, matches |
| R2 `put()` with a failed precondition | returns `null`, object unchanged | "In the event that a precondition specified in `options` fails, `put()` returns `null`, and the object will not be stored." ([R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)) | documented, matches |
| R2 create-only put | `If-None-Match: *` header and `etagDoesNotMatch: "*"` both refused on an existing key | `If-None-Match: *` is documented as create-only ([R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)), and `onlyIf` accepts `Headers`. `"*"` is **not** documented as an `etagDoesNotMatch` value | adapter switched to the documented header form |
| R2 write blocked by a bucket lock | not exercised | the S3 API returns `409 ObjectLockedByBucketPolicy` rather than `412` (conditional operations) | not covered; no bucket lock is configured |

## Migration ledger (#595)

`test/migration-ledger.mjs` runs `wrangler d1 migrations apply --local` through the same harness, with the same offline settings, and pins the ledger's behaviour:
- the ledger after a full apply;
- a rerun after a later chain is added;
- a file that fails at its last statement, then the corrected file;
- "applied but not recorded" for 0017 and 0008.

It also replays every migration with its ledger row removed at the node:sqlite level, on an evolved populated fixture, and checks each file against its expected outcome (`REFUSED`, `NOT_REPLAY_SAFE`). It is registered in `test/run.mjs` and takes about 30 s.
