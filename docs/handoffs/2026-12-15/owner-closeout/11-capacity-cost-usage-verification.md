# 11. Capacity, cost and paid-usage verification (#193, #203, #254, #528, #786, #793, #856–#861)

**Snapshot:** 2026-12-16 ~01:10Z, `main` `580e24b`. Verified against the issue acceptance text, the code and docs on `main`, and open PR branches. Branch heads read: #704 `festive-shannon-bntnaa-s08q`, #884 `534c3e9`, #909 `focused-rubin-fpskyo-validation`, #922.

**No service was bought, no limit was changed and no external system was written.** Cloudflare documentation was read through the docs search tool only. Reproductions ran locally against copies of the repository modules, on synthetic inputs.

Verdicts: **Met**, **Partial** (part of the requirement is shown), **Gap** (not shown), **Defect** (shown wrong, with a reproduction), **Absent** (no implementation exists).

## Summary

| # | Check | Verdict | Where |
|---|---|---|---|
| 1 | #193 components and limits inventoried | Met (as documented) | `docs/architecture/data-plane.{md,json}` |
| 2 | Measured vs estimated assumptions | **Gap**: nothing is measured | same; `load-test.md` |
| 3 | #203 profile names workload and data volume | Partial | `scripts/loadtest/workloads.json`, `load-test.md` |
| 4 | Per-request / per-job / whole-run DB costs separated | Partial | `load-test.md` §D1 |
| 5 | Load results include retries and recovery | **Gap** | `scripts/loadtest/*` |
| 6 | Isolated environment named; differences from production | **Gap** | `load-test.md` (#80 open) |
| 7 | #254 objectives derived from measured baselines | Partial (enforced in structure; no real baseline) | PR #909 |
| 8 | Freshness separate from availability per class | Met on PR #909; latency **Gap** | PR #909 `objectives.json` |
| 9 | Evidence that triggers a coverage freeze or rollback | Partial | PR #909 `objectives.js`; `data-plane.json` alarm action |
| 10 | #528 outside-compute questions | Met on PR #704 (not merged) | PR #704 `outside-compute.md` |
| 11 | No outside compute treated as approved | Met on `main` and PR #704 | grep and register |
| 12 | #786 terms reconciled with the strict source policy | Partial: three open points | PR #884; Cloudflare docs |
| 13 | #793 36-month projection states retention and growth | **Defect** (storage pricing; fix pushed to PR #884 as `45642aa`) and **Gap** (retention) | PR #884 `cost-model.js` |
| 14 | Storage / replay / inference / API / report drivers separated | Partial | PR #884 `METERED_UNITS` |
| 15 | #856 membership vs metered AI | **Absent**, plus a contradiction in `tiers.js` | `worker/lib/tiers.js` |
| 16 | #857 price-book version on each receipt | Partial; settlement defect **fixed 2026-12-16** | `usage-pricebook.js`, `usage-ledger.js` |
| 17 | #858 reservation atomic under concurrency | Partial: serialized proof only | `usage-ledger.js`; test output |
| 18 | #859 settles accepted usage only; idempotent reversal | Partial; callback-id defect **fixed 2026-12-16** | `usage-ledger.js` |
| 19 | #860 estimate, maximum, receipt reconcile | **Absent** | — |
| 20 | #861 recurring ceiling vs retries and fan-out | **Absent** | — |

## 1–2. #193 inventory; measured versus estimated

**Components (7):** `pages`, `workers_api`, `scheduled_triggers`, `queues` (M1), `d1`, `r2` (M1), `kv`. Systems of record are assigned for 6 data classes; retention rules exist for 7.

**Limits (22 rows):**
- Workers: subrequests 10,000; CPU (HTTP and cron); memory 128 MB.
- Cron: count; granularity.
- Queues: batch, message, retries, consumer, delivery, plan.
- D1: size 10 GB / 1 TB; row 2 MB; statement (100 KB, 100 bound parameters); queries 1,000 per invocation.
- R2: object, key rate, operation classes.
- KV: value, write rate, consistency.

Every row has a plan (`workers_paid`), URL and `read_on: 2026-12-14`, and status `confirmed`.

| Assumption | Kind | Evidence |
|---|---|---|
| All 22 limit values | **Documentation, not measured** | `status: confirmed` means read from Cloudflare docs; no row has a measurement field |
| Cost ceiling $50/month, base fee $5 | Owner decision (2026-12-13) | `cost_model.approved_on` |
| Projection against the ceiling | **Not computed** | `cost_model.verdict: not_computed` |
| Monthly public reads | **Not set** | `projection_reasons: monthly_volume_not_set` |
| Unit prices (requests, D1 rows, KV) | Documentation, read 2026-12-11 | `load-prices.json` |
| Retention durations | Rules stated; durations **open** | open decision `retention-durations` |
| Queues and R2 as M1 components | **Not provisioned**: `wrangler.jsonc` has no `queues` or `r2_buckets` binding | `wrangler.jsonc` |

These values were not re-read against live documentation in this session. The next #203 full run is the step that turns rows into `measured` or `limit_reached`.

## 3–6. #203 load test

| Check | Finding |
|---|---|
| 3 Workload and volume | Five workloads are named, each with rates or cohorts (public-read 5→20→50 rps; ingestion cohorts 25/100/250; backfill 30 days; failure 20 rps with 30% upstream timeouts; cold start 20 rps). The results file carries `dataset_hash`. **Missing:** the dataset's size (rows, bytes, assets per cohort). Cohorts report `seeded: false` until the asset tables exist (#110, #111), so the data volume tested is not established |
| 4 Cost layers | **Per invocation:** `d1_statements.per_invocation_max/mean` per workload (scheduled ticks are measured per invocation). **Per request:** paced HTTP steps share one counter, so only a step mean is reported, with no per-request maximum. **Whole run:** `usage.d1_statements`, rows read and written. **Cost:** rows only, per run and per 1,000 assets or reads. **Missing:** a per-job cost line (e.g. one `ingest` tick in USD) |
| 5 Retries and recovery | **Gap.** The driver has no retry counter (`grep -i retr scripts/loadtest/` finds nothing). The failure workload injects timeouts and checks that success never rises above the fault-free run, but the "last complete cohort served" path (#198) is not on `main`. PR #922 (draft) adds "bounded retries per cycle" to a synthetic contention driver; that is not the #203 driver |
| 6 Isolated environment | **Gap.** No isolated environment exists (#80). `guard.mjs` defines isolation negatively (not a route host, not the production `workers.dev`, no production binding id, not `ENVIRONMENT=production`). There is no record of how the future environment will **differ** from production (plan, region, binding sizes, cron set, data volume, cache warmth) |

**Next action (maintainer):** add `dataset.rows/bytes`, per-job cost and a `retries` block (attempts, retried, recovered, gave_up) to `defiscoring.loadtest.results/3`, plus an `environment_differences` section, required before a full run is accepted. **Owner:** provision the isolated environment (#80). That is a Cloudflare change, not made here.

## 7–9. #254 objectives

| Check | Finding |
|---|---|
| 7 From measured baselines | `validateRegister` (PR #909) refuses a numeric objective without `baseline_ref` matching `bl_…`, a register version and a changelog entry. All entries are `not_yet_set`. The health baseline is **synthetic only** (owner decision 2026-12-14, `health-baseline.md`). So the rule is enforced, but no objective can be set yet |
| 8 Freshness vs availability | **Separated:** 8 `kind: dataset` freshness entries (wallet_score, price_observation, supply_observation, protocol_catalog, governance_votes, sanctions_list, nft_floor, rwa_dossier_review) and `kind: surface` availability entries (e.g. `GET /api/admin/health`, `GET /api/v1/rankings/{cohort}`). **Gap:** no latency objective exists (0 entries), though #254 asks for "availability and latency" per public read surface |
| 9 Freeze or rollback triggers | `growthAllowed()` refuses cohort growth on `headroom_below_requirement`, `headroom_unmeasured` or `requirement_not_set`, naming the constraint. Misses map to `CONSEQUENCES` (`label_stale`, `withhold`, `review`). The #193 alarm action reduces crawl frequency before retention. **Missing:** an explicit **rollback** trigger (shrink cohort or withdraw a class after N missed intervals) and the numeric headroom requirement |

**Proposed trigger evidence (for owner approval; no values asserted):**

| Trigger | Evidence that fires it | Action |
|---|---|---|
| Freeze growth | `growthAllowed` false; or a #203 limit row at `limit_reached`; or the projection above the $50 ceiling | Refuse expansion; publication config names the constraint |
| Roll back a cohort | A dataset freshness objective `missed` for K consecutive intervals (K set after baseline), or attainment `unknown` beyond the allowed missing share | Withdraw the newest assets from the published cohort; keep the last complete cohort |
| Withhold a class | Consequence `withhold` on any class objective | Public label "withheld", no rating shown |

## 10–11. #528 outside compute

- PR #704 (open, not merged) adds `docs/architecture/outside-compute.md` and three `prerequisites.json` rows: `outside-cpu-batch-compute`, `outside-accelerator-compute`, `outside-analytical-store`. All three are `undecided`, with `decision: null` and "without it" text, and consumers are marked `later` (no M0–M2 block).
- **Questions sheet:** runs per month, completion time, peak concurrency, memory, run time, region and residency, data scope, availability by access class, dedicated hardware, spend ceiling. Each is answered with a source, or with "to be set after baseline measurement" and the measuring issue.
- **Item 11:** `main` contains the three rows only as proposals (`docs/decisions/cards-2026-12-14.md`). PR #704 states "No option is recorded as chosen". A repository-wide search found no outside provider marked approved, selected or enabled. Cloudflare Containers is listed as a **candidate only**.
- **Gap against #528 acceptance:** the rows are not on `main` until #704 merges, and no candidate row has a terms link and date read in the repository (the owner's evidence is on the issue).

## 12. #786 terms against the strict source policy

The strict policy `cloudflare-strict-source` (PR #884) admits only Cloudflare-native sources and excludes `self_hosted_node`, `external_rpc`, `tunnel_to_third_party_node` and `public_fallback_endpoint`. The gate record keeps all 15 gates `unresolved`, the quote `null` (cost `unknown`), activation `none`, and five uses decided independently.

Public documentation read 2026-12-16 (developers.cloudflare.com/web3):
- The Ethereum Gateway is an add-on, set up "after purchasing a gateway subscription". Usage-based billing on every plan; 15 gateways (Enterprise unlimited); 500,000 HTTP requests included (Enterprise 1,000,000). Page updated 2026-08-14.
- Uncached reads are fetched "from Cloudflare's own IPFS or Ethereum nodes" (About, updated 2026-05-01).
- Unsupported methods return 403. Writes are possible through `eth_sendRawTransaction`.

| Point | Reconciliation | Owner decision |
|---|---|---|
| Upstream (`upstream_dependencies`) | The docs say Cloudflare's own nodes, which fits the strict policy. A docs page is not written terms. The gate stays `unresolved` until a reviewer dates it | Accept the docs statement as gate evidence, or require written confirmation |
| Purchase | A subscription purchase is required. The `test_access` gate exists so that a test run is approved separately from any commercial release | Not purchased; the owner decides |
| Write methods | The Gateway accepts `eth_sendRawTransaction`; the pilot is read-only. **Gap:** PR #884's `worker/lib/chain/strict-gateway.js` has no method allow-list (it names no `eth_` method), so refusing writes is not enforced in code | Maintainer: add a read-only allow-list that refuses `eth_sendRawTransaction`, with a test. No owner decision needed |
| Included requests | 500,000 HTTP requests included on non-Enterprise plans | A cost input for #793 only once read from the plan's own terms; the cost stays `unknown` (no quote) |

## 13–14. #793 36-month projection

| Check | Finding |
|---|---|
| Growth | Stated per profile: `monthly_growth` compounding from `ramp_start_month`, four profiles (development, initial, medium, high) |
| Retention | **Gap.** No retention input. Stored volumes (`d1_storage_gb`, `r2_storage_gb`) are modelled with the same compounding as traffic, not as accumulated writes minus deletions under a retention rule. Example: 100 GB at 10% monthly growth becomes 2,810 GB by month 36 whatever the retention policy |
| **Defect: storage price units** | `monthCost` divides every price by 1,000,000 (`usd_per_million`), including storage, although the comment says "(or per unit for storage)". Reproduction: 100 GB at a synthetic 0.015 USD per GB-month gives **0.000002 USD, expected 1.5**. Tests price only `worker_requests`. Fix: a `per_unit` price kind for storage, plus a storage test. **Update 2026-12-16:** fix prepared and tested against PR #884 head `534c3e9`: `PER_UNIT_METERS` (`d1_storage_gb`, `r2_storage_gb`, `bandwidth_gb`) are priced with `usd_per_unit`, and a `usd_per_million` on them leaves the meter unpriced. 4 new checks; 35/35 `cost-model` and 252/252 suites pass. Pushed to PR #884 as `45642aa` with the owner's permission |
| 14 Drivers | Units cover storage (`d1_storage_gb`, `r2_storage_gb`, R2 class A/B), inference (`ai_neurons`), API (`worker_requests`, `bandwidth_gb`), compute (`worker_cpu_ms`, `batch_compute_s`), and report rendering (`browser_seconds`). Unit costs exist for 1,000 wallet scores, a protocol assessment, a monitored wallet-month and a completed Pro report. **Missing:** a **replay** driver (replay is costed only as `storageWorkload` operation counts, not in the 36-month totals) and output grouped by driver (lines are per meter, not per driver) |

## 15–20. Paid usage (#856–#861)

Run on `main`: `node test/usage-ledger.mjs` gives 45 passed, 0 failed (#857–#859 only).

| # | Issue | Finding |
|---|---|---|
| 15 | #856 | **Absent:** no plan-rights reconciliation code. **Contradiction found:** the `tiers.js` header says only `plus` has the "AI explainer", but its entitlements give `pro` `ai.explain.day: 20` (free 0, plus 200, enterprise 100,000). #856 requires that "existing daily explanation entitlements are not silently rebilled", so the owner must first say which is true. Quota windows are rolling 30-day periods, not calendar months, which matters for a monthly ceiling (#861) |
| 16 | #857 | Each receipt carries `rate_revision`; `classifyReceipt` refuses a mismatch with the book in use (`revision: synthetic-2026-12-15`, every route `qualified: false`). The journal records `rate_revision` per entry. **Defect:** `PayerLedger.settle()` takes `priced.nano` without a revision and never compares it with the job's `rate_revision`. Reproduction: usage priced as "SOME-OTHER-BOOK" settles and is journaled under `synthetic-2026-12-15`. Also, `priceRun` lines do not record the revision used. **Fixed 2026-12-16 on this branch:** `priceRun` returns `rate_revision`; `settle()` refuses `rate_revision_missing` / `rate_revision_mismatch` before any charge, leaving the job open and the callback id free. 5 new checks (3 fail on the old code); 56/56 pass |
| 17 | #858 | Check and write are synchronous with no `await` between them, which is correct for one Durable Object per payer. Two 6M reservations against a 10M cap on one instance: the first `ok`, the second `over_payer_cap`. **Not shown:** true concurrency across isolates. No Durable Object class or binding exists in `wrangler.jsonc`, and the contract says "Serialized evidence only". Until the DO is wired and tested in workerd, atomicity holds only by design |
| 18 | #859 | Settles only with `accepted_digest`; missing counters, over-cap, no accepted output and lost permission release the hold with no charge and keep the vendor cost; refunds are idempotent per `refund_id` and capped at the capture; statement rounding happens only at the end. **Defect:** `settle()` records `callback_id` **before** validating state. Reproduction: an early callback on a `reserved` job is refused, then the real redelivery after dispatch returns `{ok: true, duplicate: true}`, the job stays `dispatched` with its hold open, and `reconcile()` reports OK, so the stuck hold is invisible. **Fixed 2026-12-16 on this branch:** `callback_id` is recorded only after the job settles or releases, and an id already used by another job returns `callback_conflict`. 6 new checks in `test/usage-ledger.mjs` (3 fail on the old code); 51/51 pass. Also, `callbacks` and `refunds` are in-memory sets; callback ids are not journaled, so their survival across a restore is unspecified |
| 19 | #860 | **Absent:** no estimate, maximum, receipt or statement UI or route |
| 20 | #861 | **Absent:** no recurring-review authorisation, period lock or catch-up guard |

## Owner decisions surfaced (none taken)

| ID | Decision needed | Evidence | Safe option | Next action |
|---|---|---|---|---|
| R35 | Which AI explanation allowance Pro has today (header vs entitlements) | `tiers.js` L9–L10 vs `ai.explain.day` | Treat the entitlements as live (avoid silent loss) until decided | Record on #856 |
| R36 | Monthly AI ceiling: calendar month or rolling 30 days | `tiers.js` window comment; #861 | Rolling, matching existing quotas | Record on #861 |
| R37 | Accept the Cloudflare docs statement ("own nodes") as `upstream_dependencies` evidence | §12 | Keep `unresolved` until written terms | Record on #786 |
| R38 | Isolated environment for #203 (#80) | §6 | Keep the dry run only | Provision when ready; no change made here |
| R39 | Retention durations (`retention-durations` open decision) | `data-plane.md` | Rules only | Set durations, so that #793 can model storage stock |

## Repository follow-ups (maintainer, no owner decision)

1. `cost-model.js`: per-unit storage pricing (fixed on PR #884, see item 13); add retention-driven storage stock; add a replay driver.
2. `usage-ledger.js`: ~~validate state before recording `callback_id`~~ (fixed); ~~require and compare `priced.rate_revision` with `job.rate_revision`~~ (fixed); journal callback ids.
3. `usage-pricebook.js`: include `revision` on every `priceRun` line.
4. `scripts/loadtest`: retries block, per-job cost, dataset size, environment-differences section.
5. `objectives.json` (PR #909): add latency entries per public surface; add a rollback consequence.
6. `strict-gateway.js` (PR #884): read-only method allow-list; refuse `eth_sendRawTransaction`.
