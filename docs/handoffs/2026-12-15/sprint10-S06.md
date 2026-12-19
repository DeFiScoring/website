# Sprint 10 — S06 handoff: Cloudflare data plane, ingestion and operations

Date: 2026-12-15. Base: main `4f50091a`. Branch: `claude/s06-ingestion-ops-17973484925437`.
PR: DeFiScoring/website#693. Claim and coordination: DeFiScoring/website#200 (comment 7740125537).

## Summary

I audited the 22 primary issues against their acceptance lists on main. Most of the implementation was already merged in earlier sessions. This slot closes the gaps that need no migration and no shared-config edit. Each gap is closed with a check that fails on the old code, or that adds coverage where none existed.

What stays open needs one of these:
- the owner (decisions, licences, the isolated environment, production data);
- a D1 migration reservation through S03;
- edits to `worker/index.js`, `wrangler.jsonc` or `test/run.mjs`, which feature PRs may not make.

Nothing was purchased. Nothing was deployed. No live collection or backfill ran, and no live provider was called. All evidence below is synthetic or offline.

## Test results

| Run | Result |
|---|---|
| `npm test`, full local suite on this branch | 246/246 suites, 13,244/13,244 checks, exit 0 |
| `bundle exec jekyll build` | clean |
| `git diff --check` | clean |

Changed or extended suites (run with `node --import ./test/lib/net-guard.mjs`):

| Suite | Before | After |
|---|---|---|
| freshness | 42 | 44 |
| sanctions (includes admin health) | — | 53 |
| source-monitor | 74 | 79 |
| job-matrix | 120 checks | 154 checks (matrix 132 cases, 0 expected failures) |
| ingest-contract | 58 | 63 |
| evidence-runtime | 27 | 30 |
| evidence-types | 43 | 56 |
| data-plane | 31 | 38 |
| health-baseline | 29 | 44 |
| validation-archive | 44 | 45 |
| control-events | 23 | 25 |
| control-events-d1 | 21 | 22 |

Unchanged suites re-run green:

| Suite | Result |
|---|---|
| jobs | 37/37 |
| scheduled-runs | 17/17 |
| job-lag | 23/23 |
| ingest | 21/21 |
| ingest-retry | 42/42 |
| backfill | 48/48 |
| admin-backfill | 13/13 |
| disabled-no-calls | 16/16 |
| provider-matrix | 15/15 |
| provider-scenarios | 10/10 |
| replay | 51/51 |
| cohorts | 97/97 |
| return-series | 32/32 |
| evidence-store | 49/49 |
| observation-store-d1 | 29/29 |
| loadtest | 93/93 |
| api-contract | 99/99 |
| claims | 141/141 |
| contract-index | 112/112 |
| facts | 95/95 |

## Capacity measurements

- **Production measurements:** none. Running the load test against the isolated environment is OWNER-ONLY (DeFiScoring/website#80, open decision `gated-bindings`).
- **Synthetic, offline:** `node scripts/loadtest/run.mjs --dry-run` at commit `4f50091a`. Every figure below is modelled, not measured.

| Field | Value |
|---|---|
| Schema | `defiscoring.loadtest.results/2` |
| Mode | `dry_run` |
| `config_hash` | `f3b618f4…1cafe` |
| `dataset_hash` | `5ba6cca2…591c2` |
| Workloads | public-read, ingestion, backfill, failure (timeoutShare 0.3, seed 203), cold-start: all `completed` |

- Ingestion lists `ingest` (`*/30`) and `rescore` (`*/15`) as available. With `INGEST_ENABLED` unset, the ingest ticks record `skipped`.
- Cost: `run_usd`, the per-1,000 figures and `monthly_projection_usd` are all `null`. The ceiling comparison is `not_computed` against the approved $50 per month.
- D1 accounting (#577): invocation-level statement totals and run-level rows read and written are reported separately. Rows stay `null` (unpriced) when the binding does not report them (#640; `loadtest` 93/93).

## Task status

| # | Task (issues) | Status | Evidence / change |
|---|---|---|---|
| 1 | Reconcile epics (#109, #114) | Done (mapping) | Mapping below. #109's children are merged; the M1 release gate waits on the owner's one-week baseline. All 11 children of #114 are open; their remaining items are listed per task. |
| 2 | Job/run/checkpoint state (#142) | Met on main | All six criteria. Migration `0016_job_state.sql` (the issue text says 0015; the slot moved). `jobs` 37/37, `scheduled-runs` 17/17. Checkboxes can be ticked. |
| 3 | Separate ingestion from rescoring (#144) | Met except one item | Own `*/30` cron, own budget, zero wallet writes (`ingest` 21/21). The preview guard is owner-dependent: `worker/handlers/ingest.js` refuses only when `ENVIRONMENT` is set to something other than production. The owner should set `ENVIRONMENT=production` before enabling ingestion. |
| 4 | Resumable backfill (#145) | Met on main | All 7 fixtures, ceil(N/k), budget, admin controls, D1 approval cursor, runbook. Unconfigured sources make no calls (`disabled-no-calls` 16/16). |
| 5 | Freshness contracts (#146) | Advanced in this PR | Sanctions staleness now reads the registry: exactly 48 h is now stale, where the old code used `>`. The threshold lint is case-insensitive and covers constants (allowlist: the rankings cache age, #146). Admin health gets an additive `freshness` array, worst first. Still open: wallet-score `as_of`/`freshness` fields, the expired-input exclusion fixture, owner approval of budgets, and the production baseline. |
| 6 | Provider-failure fixtures (#147) | Advanced in this PR | Asset ingestion is now in the job × fault matrix, asserting (a)–(e) for every fault kind plus empty. The 16 read-level defects stay registered against #119 (listed and linked, not zero). |
| 7 | Lag, depth, consecutive failures (#148) | Met except the baseline | `job-lag` 23/23. Owner threshold: failing from the 2nd consecutive failure (#635). The one-week production baseline is OWNER-ONLY. Backfill progress in the health view is a follow-up (below). |
| 8 | Cloudflare decisions (#193) | Advanced in this PR | M1 availability per component: queues available, citing confirmed limit `queues.plan`; R2 `owner action needed`. Cost ceiling of $50 recorded from `load-prices.json`, verdict `not_computed`. `limits-confirmation` marked decided (read by S06 from official pages, 40fb2666). The `data-plane` checks enforce all three. The record stays `proposed` until the owner accepts it. |
| 9 | Evidence taxonomy and provenance (#194) | Advanced in this PR | The taxonomy fingerprint is pinned in the doc changelog, so a type or field change without a new version now fails. Left for after #670: remove 7 stale call-site rows and add `dataset` to `COMMON_OPTIONAL` (both edit `worker/lib/evidence.js`). |
| 10 | Licensed feeds and redistribution (#195) | Partial; owner decision | Pure `fieldPermitted()` with page/export/api channels, run over the 4 synthetic fixtures (display-only, expired, unknown class, shared upstream). No licence is assumed to be approved; the classes are provisional. Feed comparison, terms reading and the decision are OWNER-ONLY. |
| 11 | Immutable R2 evidence (#196) | Advanced in this PR | Release-checklist orphan query (`docs/smoke-checklist.md` §D), run from the doc text on the D1 shim: 0, then 1 with an orphan. Corrected the doc's claim that the migration was missing. The production bucket waits on `gated-bindings`. |
| 12 | Ingestion idempotency (#197) | Advanced in this PR | The writer lint covers every `*observations*` table, including interpolated table names. Allowlist with stale-entry check. Per-key apply count is 1 across reorg replay. |
| 13 | Atomic cohort pointer (#198) | Library met; storage blocked | `cohorts` 97/97. Needs a `cohorts`/`current_cohort` migration reservation and endpoint wiring (`worker/index.js`). |
| 14 | Deterministic replay (#199) | Met on main | All 8 criteria (`replay` 51/51). Ready for the owner to tick and close. |
| 15 | Point-in-time archive (#245) | Format met; storage blocked | The export note now carries the "unless a licensed historical dataset is added" caveat. Retention and storage need archive tables (migration reservation). |
| 16 | Read-only feed monitoring (#201) | Advanced in this PR | New isolation check: a full replay tick against 98 real-migration tables leaves every row count and the content hash unchanged, and the bindings are never touched. Persistence, cron and separate credentials are blocked (migration, `wrangler.jsonc`, owner). |
| 17 | Capacity testing and D1 accounting (#203, #577) | #577 met; #203 offline only | #577: all 8 criteria have named checks (#640). #682 (S01) is the separate path-with-spaces CLI fix, so no S06 driver change is needed. #203: the stale "ingest not wired" sentence in `load-test.md` is fixed. The live run is OWNER-ONLY. |
| 18 | Service and freshness baselines (#254) | Pre-baseline scaffolding in this PR | `docs/data-contracts/objectives.json`: every entry is `not_yet_set` with a null value. `validation/lib/objectives.js` gives `attainment()` (met, missed, unknown, not_yet_set) and `validateRegister()`; a number needs a `bl_` baseline and a changelog entry. Five synthetic series are tested. Any numbers require an owner-approved measured baseline. |
| 19 | Protocol control events (#508) | Met in library; wiring blocked | Stored `delay_ms` is asserted. Claims self-test against "real-time". The cron still passes `protocol_events: []` until the D1 store has a migration. |
| 20 | Market quality and return series (#512) | Met on main except caller wiring | `return-series` 32/32. Limits are configuration. `realizedVolatility`/`maxDrawdown` in `common-dimensions.js` still take bare arrays. Routing them to the builder waits for #645, which edits that file. |

## Migration requests (via S03 on DeFiScoring/website#200)

None of these is used in this PR. Each needs a reserved slot.
1. `cohorts`, `current_cohort` (#198): durable pointer, rebuild after KV loss.
2. `source_probe_results` (#201): monitor results, kept apart from product tables.
3. `control_event_observations`, `control_event_runs`, `control_event_checkpoints` (#508). Shapes are in `worker/lib/control-events-d1.js`.
4. PIT archive tables (#245), with retention outside product pruning.
5. `source_licences` (#195), only after the owner's licence decision.

## Data licensing

- All fixtures are synthetic or replayed from committed synthetic datasets.
- No licensed or vendor data was added.
- `fieldPermitted()` maps the existing provisional licence classes onto channels. `vendor_terms_restricted` and `unknown` map to `none`, so they are withheld everywhere.

## Resource usage and test environment

- Local container with node and the repo's `npm ci`.
- The net guard stays active, and no outbound request left the tests.
- workerd is not used by the changed suites.
- The full suite took about 5 minutes locally.

## Outstanding production dependencies (owner)

- Isolated environment and R2 bucket approval (`gated-bindings`, #80).
- `ENVIRONMENT=production` set before `INGEST_ENABLED=1` (#144).
- Retention durations (#193).
- Licence decisions (#195).
- A one-week production baseline (#148, #146, #254).
- Acceptance of the #193 record.

## Exact next actions

1. **Owner:** review this PR. Then tick #142, #145 and #199 (all criteria met) and close #577.
2. **S03:** reserve the five migration slots above. After that, S06 wires the cohort pointer (#198), monitor persistence (#201) and control-event collection (#508). The `worker/index.js` hunks go through S03 as patches.
3. **After #670 merges:** in `worker/lib/evidence.js`, remove the 7 stale call-site rows, add `dataset` to `COMMON_OPTIONAL`, and re-pin the taxonomy fingerprint (#194).
4. **After #645 merges:** route `realized_volatility`/`max_drawdown` to `seriesVolatility`/`seriesDrawdown`, with an equality test (#512).
5. **Follow-up:** add a backfill progress section (`backfillReport`) to admin health, with a check in `test/admin-backfill.mjs` (#148, scope item 7).
6. **Follow-up:** add wallet-score `as_of`/`freshness` and the expired-input exclusion fixture (#146).

## Pull request

DeFiScoring/website#693, from `claude/s06-ingestion-ops-17973484925437` (first commit `714c0b4d`).

## Update 2026-12-19: follow-ups

The follow-ups were done on branch `claude/s06-followups-179763973115962` (claim on DeFiScoring/website#200, comment 7857252494). Next actions 3–6 above:

| Action | Status | Change |
|---|---|---|
| 3 (#194, after #670) | Done | Taxonomy version 2. `dataset` is now optional. Six stale call-site rows are gone, and three NFT rows are kept because they go through the `tierFetch` wrapper. A stale call site now fails the suite. Fingerprint re-pinned. Trust register and confirmation record regenerated. |
| 4 (#512, after #645) | Done | `realizedVolatility` and `maxDrawdown` accept builder series: gaps are reported, not bridged, and redenomination produces no artificial return. Bare arrays are unchanged. |
| 5 (#148) | Done | Admin health `backfills` (newest 20 plans: done/total, gaps). It is `null` without the job tables. |
| 6 (#146) | Partial | `/api/wallet-score` gains additive `as_of` and `freshness` (documented in `api.md`, replayed by api-contract). `excludeExpiredInputs` is tested, but it is not applied inside `computeWalletScore`: that changes the frozen model and needs owner approval. |

Still open:
- Two outbound paths that use an injected `fetchImpl` are not in the call-site map: `ingest-market-sink.js#fetchTransport` and `chain/egress.js#rpcCall`. Classifying them is a disclosure decision for the #194 or trust-register owner.
- On main, `test/changelog.mjs` fails on duplicate notes for #174 and #73. These are not from S06.
