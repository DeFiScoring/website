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
node test/workerd-runtime.mjs --only M            # d1_statements metering contract on workerd D1
node test/workerd-runtime.mjs --only R            # binding contract and refusal when a binding is missing (no workerd start)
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
| evidence | #196 store on real bindings (`test/workerd-evidence.mjs`) | Runs the production `worker/lib/evidence-store.js` + `evidence-runtime.js` against workerd's D1 and R2, persisted with `resourcePersistencePath`. Covers: an R2 create followed by a failed manifest write (unavailable, then a retry with no second object write); different bytes at a content key are never replaced (the real R2 conditional put is refused) and the store refuses the write as `write_failed` / `object_mismatch` with no manifest row, so the read is `missing` and the publication is `unavailable`; an object stored and then overwritten through the raw R2 binding reads as `tampered` and its bytes are never returned; a cold restart keeps class, state, tombstone and bytes; an in-order replay of an out-of-order first pass writes nothing. |
| R | Binding contract | `bindingContract()` in `scripts/workerd-harness.mjs` compares the local config with `wrangler.jsonc`. Every production binding (assets, KV, D1, vars) must exist locally under the same name, except `AI`, which is remote-only and listed with its reason. No account id, route, `workers_dev`, or production KV/D1 id may appear locally. `start()` refuses with `HarnessBlocked` (`status: "blocked"`, naming the binding) before workerd starts, instead of failing later inside a handler. |
| M | Load-test metering (`d1_statements`) | `scripts/loadtest/metering-contract.mjs` wraps D1 in workerd with `scripts/loadtest/metering.mjs`. The same cases also run on the shim in `test/loadtest.mjs`: a two-statement batch counts 2; `prepare`/`bind` count 0; a bound statement counts on each execution; mixed bind and batch are not double-counted; direct `run`/`all`/`first` count once per call; a bound batch counts one per statement; a failed, rolled-back batch counts every statement it requested and surfaces the binding's own constraint error; an empty batch counts 0 (workerd throws `No SQL statements detected`, the shim returns `[]`: the one known throw difference); `exec` counts 1. Counts are compared case by case with the shim. |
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
