# Regressions in the local Cloudflare runtime (workerd)

`npm test` runs the Worker in Node, against a node:sqlite D1 shim (`test/d1.mjs`) and a Map-backed KV. These suites run the **same Worker in workerd** instead. Some behaviour only exists in the Cloudflare runtime; these suites pin it.

Everything here is credential-free and offline:

- **Config.** A derived, local-only wrangler config is written to a temp directory. It has no `account_id`, routes, AI binding or build command, and uses local binding IDs. The production `wrangler.jsonc` is read but never used as is.
- **Bundle.** The Worker is bundled by `wrangler deploy --dry-run`, the same offline step as the #131 gate.
- **Runtime.** The bundle runs in the lockfile's Miniflare, with in-memory or temp-dir D1 and KV. The harness answers every outbound `fetch` with 503 and records it.
- **Nothing remote.** No remote D1 command is run, nothing is deployed, and no provider is called.

## Commands

```bash
npm ci
```
```bash
node test/workerd-runtime.mjs                     # A+B+C+D+N, ~30 s
```
```bash
node test/workerd-runtime.mjs --only N            # negative fixtures only
node test/workerd-evidence.mjs                    # evidence store (#196) on workerd D1 + R2, with a cold restart
```
```bash
node test/workerd-runtime.mjs --self-test         # the detectors can fail; no runtime
```
```bash
bundle exec jekyll build && node test/workerd-flow.cjs   # keyboard flow, desktop + 390 px, ~30 s
```
```bash
node scripts/workerd-harness.mjs serve --site _site      # click through it yourself on 127.0.0.1:8788
```

`--json <file>` on either test writes results, timings and findings. When a check fails, its route, status, headers and body (or a screenshot and the URL) go to `$WORKERD_ARTIFACTS`, a temp dir by default. Nothing is written when every check passes.

## What each group pins

| Group | What | How |
|---|---|---|
| A | Local D1 migrations on **populated** data | The real `wrangler d1 migrations apply --local` to 0016, then `wrangler d1 execute --local --file test/fixtures/workerd/populated-0016.sql`, then the remaining migrations. Afterwards: no table gained or lost rows, `PRAGMA quick_check` is ok, `foreign_key_check` is clean, and the edge rows are unchanged. |
| N | Negative fixtures | `test/fixtures/workerd/negative/`. A 6-term compound SELECT must be refused, and a migration that silently drops rows must be reported. |
| B | Static response vs API fallback | `/`, `/assets/*`, an unknown page, real API routes, an unknown `/api/*` (GET and POST) and an `OPTIONS` preflight, all through the real assets binding (`run_worker_first`, SPA not-found). |
| C | Cron and replay with missing provider data | Every cron in `wrangler.jsonc`, then the same tick again. No secrets, and every outbound request fails. Checked: no job throws; no score or alert is written from missing data; only known provider hosts are called; the replay changes nothing; an unknown cron does nothing. |
| D | Binding semantics | Probes run on workerd and on the shim, reported as a parity table. A real-KV rate limit trips at its limit. KV TTLs under 60 s are checked statically. |
| evidence | #196 store on real bindings (`test/workerd-evidence.mjs`) | Runs the production `worker/lib/evidence-store.js` + `evidence-runtime.js` against workerd's D1 and R2, persisted with `resourcePersistencePath`. Covers: an R2 create followed by a failed manifest write (unavailable, then a retry with no second object write); different bytes at a content key are never replaced (the real R2 conditional put is refused) and the read reports tampered; a cold restart keeps class, state, tombstone and bytes; an in-order replay of an out-of-order first pass writes nothing. |
| flow | discover → inspect → compare → export | Keyboard only, on `_site` served by the real Worker, at 1280×800 and 390×844. The unchanged `test/account-login-ui.cjs` also runs against the workerd-served site. |

## Findings (main @ `727df06`)

1. **Migration 0017 does not apply on D1.** It has a 7-term compound SELECT, and D1 allows 5. `npm run migrate:local` stops at 0017. **PR #472** fixes it; this suite is stacked on that PR.
2. **The offline shim is more permissive than workerd** in 5 of 7 probes (group D):

   | Probe | workerd | shim |
   |---|---|---|
   | more than 100 bound parameters | throws | accepts |
   | 6-term compound SELECT | throws | accepts |
   | `batch()` with a failing statement | **rolls back the whole batch** | **keeps the earlier statements** |
   | KV `expirationTtl` under 60 | throws | accepts |
   | an integer above 2^53 | rounded silently | throws |

   Also: D1 refuses `PRAGMA integrity_check` (`SQLITE_AUTH`); `quick_check` is allowed.
3. **Versioned assets are never cached as immutable.** `withAssetCaching()` (`worker/index.js`) only sets `Cache-Control` when the response has none, on the premise that "the ASSETS binding sets no Cache-Control of its own". In workerd the binding always sends `public, max-age=0, must-revalidate`, so `/assets/*?v=` never gets `max-age=31536000, immutable`. The owner should confirm this against production response headers. Pinned as a known deviation.
4. **Unknown `/api/*` paths get the SPA home page.** GET answers 200 with HTML, and POST falls through to the assets binding. This is documented in #86 and becomes the API's 404 with #81. Pinned as a known deviation.
5. **Crons record no `job_runs` on main.** Recording is candidate work (#142, #287/#293).
6. **The gas cache can never store.** `env.CACHE.put(..., { expirationTtl: 15 })` targets a KV binding that does not exist, and it would throw if one were added with that TTL.

## Not implemented on main (named, not failed)

- **Compare:** there is no comparison page. Peer comparison is PR #323.
- **Account export download by keyboard:** it needs a signed session. Its API is covered by `test/dsar.mjs`.

## Baseline (this container, Node 22, workerd 1.20261207.1)

| Step | ms |
|---|---|
| dry-run bundle | ~1,000 |
| Miniflare start | ~700 |
| in-runtime migrations + seed | ~1,000 |
| CLI migrate 0001–0016 | ~11,000 |
| CLI migrate rest | ~3,200 |
| 3 crons, one tick | ~50 |
| replay | ~25 |
| keyboard flow, both viewports, incl. start | ~29,000 |

## CI

These suites are **not** in `test/run.mjs` or any workflow. Wiring them is for S02/S03 (#200). The suggested shape:
- `node test/workerd-runtime.mjs` in the worker job. It needs only `npm ci`.
- `node test/workerd-flow.cjs` in the site/browser job, after the Jekyll build and `npx playwright install --with-deps chromium`.

Both need #472 first.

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
