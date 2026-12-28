# Private portfolio routes (#847, #1024)

Status: **built, off by default.** `handleV1` serves these routes only when
`PORTFOLIO_API_ENABLED` is `"true"`. Until then every path is the typed 404.

Turning it on needs migrations 0056, 0059 and 0069 applied. Nothing reads a
chain or a price yet: the collector waits on admitted sources (#785), so a
snapshot stays `pending`.

Code: `worker/handlers/portfolio-v1.js`. Test: `test/portfolio-v1.mjs`.

| Route | Answer |
|---|---|
| `GET`, `POST /api/v1/portfolios` | the account's portfolios; create one (201) |
| `GET`, `DELETE /api/v1/portfolios/{id}` | one portfolio; delete it with all its rows |
| `GET /api/v1/portfolios/{id}/members?at=` | members now, or at an earlier time. `ETag` is the version |
| `POST /api/v1/portfolios/{id}/members` | `join`, `remove`, `relink` or `correct` one wallet. Needs `If-Match` |
| `POST /api/v1/portfolios/{id}/members/revert` | `{ seq }`: undo one change with a new one. Needs `If-Match` |
| `POST /api/v1/portfolios/{id}/imports` | a preview of a CSV or JSON file (201), with the names of the assets it recognised in `assets`. Writes no holding. When 10 previews or 20 files wait, the oldest file that was never imported is removed to make room |
| `GET`, `DELETE …/imports/{run_id}` | review or discard the preview |
| `POST …/imports/{run_id}/confirm` | `{ choices, accept_duplicates }`: write the holdings once |
| `GET`, `POST …/snapshots` | list; request one at a cutoff (202 with a job id) |
| `GET …/snapshots/{job_id}?view=&audience=` | the job, its versions and the sealed view |
| `GET …/snapshots/{job_id}/report?exclude=` | the snapshot as the starting figures of a personal Pro report (below) |
| `GET`, `POST /api/v1/portfolio-capacity` | the plan's wallet limits; choose which linked wallets to keep |

## Rules for every route

- A session is required. Answers are `no-store`.
- Another account's portfolio answers exactly like one that does not exist
  (404), before any version is compared.
- Unknown body fields are refused. A request cannot supply a balance, price,
  observation, role, proof or recovery path. A private key or seed phrase is
  refused and never stored.
- Ceilings bound one account's rows: 50 portfolios, 20 file sources and 10 open
  previews per portfolio, 200 rows per file, 2,000 membership changes per
  portfolio, 10 pending snapshots. They are not plan limits. No plan limit for
  portfolios or imports has been decided (`portfolio.imports` has no value).

## Members

- A change names the version it was made against. A stale version is `409
  stale_version`; a missing `If-Match` is 428.
- The `primary_login` role comes from the account's own sign-in wallet. That
  wallet cannot be removed here. It can be left out of the totals.
- A change dated in the future, or before the wallet's latest change, is refused.
- An `imported` account is listed but never observed on a chain, because it is
  outside the plan's wallet count.

## Plan limits (#1024)

The account tables are the only count (owner decision, 2026-12-22).

- A wallet joins only when it is linked or watched on the account.
- A wallet put back on the account is monitored again in the portfolios that
  kept it, at once.
- After a plan change, an unlink or an unwatch, members that no longer fit stop
  being monitored. They keep their place and history, and resume when they fit.
  Callers: billing, the admin plan change, the wallet handlers.
- Every snapshot request applies the plan again. That covers a plan that ran out
  without an event.
- With more linked wallets monitored than the plan allows, the account chooses
  (`409 selection_required`). Until then no linked wallet is observed and no
  snapshot is made. The choice then stands.
- A failure in this step never undoes or repeats the billing write.

## Snapshots

A job id is derived from account, portfolio, membership version, cutoff and
policy revision. The same request finds the same job. Without a cutoff, the
start of the current minute is used, or the latest membership change if that is
later. A wallet added seconds ago is then part of the snapshot.

The job fixes its required sources before anything is read: each member wallet,
a price and token facts for each asset the portfolio records, and a `USD/XXX`
rate when it is not kept in USD.

`D1PortfolioViewStore.sealJob()` stores what a collector read. No route calls
it. The rules are those of `sealView()`:

| Status | Meaning |
|---|---|
| `complete` | every required source was read at or before the cutoff |
| `partial` | something is missing, late or unsupported. `missing` names it |
| `rejected` | two inputs came from different chain branches. No rows are shown |

- An empty wallet read is `absent`, a known zero. A failed read is `unread`.
- A holding first found by the read has no price on the list, so the view is
  `partial` with reason `not_in_manifest`.
- A wallet that is not monitored is listed in `not_monitored`. Evidence for it is
  not accepted.
- Different evidence for a sealed job is refused unless it is a correction. A
  correction is a new version that names the one it replaces. The original can
  still be read with `?view=`.
- The database refuses updates to jobs and views, and refuses a skipped version.

A sealed snapshot becomes a stored look-through run through
[portfolio-view-run.js](portfolio-risk-v1.md#from-a-snapshot-to-a-run).

Account export (`portfolio_snapshots`) and deletion cover both tables.

### A report from a snapshot (#871)

`GET …/snapshots/{job_id}/report` returns `{ handoff, assets, left_out, view_status }`. `handoff` is the
`report-handoff/1` record that the Reports page reads once. The report is built, saved and exported on
the person's device. The route stores and charges nothing. Repeat `exclude=<asset id>` (at most 50) to
leave assets out; one that the snapshot does not hold answers 400.

- Only the newest version of the snapshot is used. `409 membership_changed` when the wallets changed
  since, `409 snapshot_pending` before it was read, `409 mixed_branch_inputs` when it was rejected.
- A holding is `missing` with `no_price`, `price_too_old` (older than the look-through limit) or
  `holding_not_readable`. A wallet that was not read is `missing` with `unread_<reason>`.
- A snapshot holds no loans. Each wallet that was read has one `loans_not_read` row, so the Loans table
  is withheld and no report can say there is no debt.
- Wallets left out of the totals appear as excluded accounts without figures. Holdings recorded from a
  file are counted in `left_out.recorded_holdings` and are not in the report.
- The answer has no wallet address, account id or portfolio id. A label that is an address is replaced
  by `Account N`.

## The page (#845)

`/dashboard/portfolios/` is built only when `portfolios_page` is `true` in
`_config.yml`. Code: `assets/js/pro/portfolios-app.js` and
`portfolios-view.js`. Tests: `test/portfolios-page.mjs`, and
`test/portfolios-browser.mjs` in Chromium at 1280, 390 and 320 px.

- A wallet is added only when the person ticks it. The active wallet never
  decides anything, and changing it keeps the open portfolio and the ticks.
- Watching a pasted address needs no connection and no signature. Text that
  looks like a private key or a recovery phrase is cleared and never sent.
- A removal, a deletion and a smaller plan say what stops and what is kept first.
- Ticks survive a trip to a wallet app for 15 minutes, in the same tab, unless
  the portfolio changed meanwhile.
- Files are imported on `/research/portfolio/import/?id=prt_…`, which the page
  links to. It previews, asks for every choice, and confirms the run it
  previewed. Checking a corrected file replaces the earlier preview. It states
  the 200 rows and 128 KB one import takes, and refuses more before sending it.
- Not on the page yet: control proof (#846).
- Not tested: a real phone, a real wallet app, a screen reader.
