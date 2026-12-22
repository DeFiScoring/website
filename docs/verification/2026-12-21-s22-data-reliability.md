# S22 data reliability — independent verification, 2026-12-21

Base: `main` at `dc7257293ea9cd570835c2ac6ff70656f5da62e8`.
The session read the issue history, #200 ownership register, contributing guide
and open PR file lists. Prior PRs #906, #922–#925, #929, #941, #1028 and
#1067 are merged, not pending implementations to duplicate. #1240 is a
separate draft follow-up to #756.

## Reproducibility and boundaries

This is a hydrated subset of the pinned repository, not a full clone. Direct
Git access failed certificate verification; source files and fixtures came
from GitHub at the pinned commit. Node 24.24.0 and the lockfile's cached
dependencies were used offline where required. Commands use the repository's
`--import ./test/lib/net-guard.mjs` guard. No live feed, deployment, production
binding, remote restore, credential or paid service has been exercised.

| Suite (`node --import ./test/lib/net-guard.mjs test/<name>.mjs`) | Passed | Scope |
|---|---:|---|
| reliability-coverage | 44/44 | E1 10,000 requests, missing slots, uncertainty, sampling and redaction |
| reliability-authority | 40/40 | E2 simulated cached and conditional read decisions; pinned verdict table |
| reliability-contention | 40/40 | E6 synthetic lanes, deferrals and tenant-specific job identity |
| reliability-versions | 61/61 | #1240 candidate; prior main 56/56; five new checks fail on main |
| reliability-restore | 20/20 | E3 simulated missing/divergent/expired evidence and generation gates |
| recovery-fence | 54/54 | two-run deterministic fence drill with fake R2 and manifest; real store code |
| evidence-store | 72/72 | content identity, create-only, tamper, missing evidence and tombstone |
| reliability-release-gate | 24/24 | E7 synthetic freshness and semantic hold reasons |
| reliability-verify-e | 56/56 | independent cross-cutting E1–E7 fixture checks |
| restore-rehearsal | 52/52 | operational restore fixture, failures, revocations and post-restore checks |
| data-plane | 41/41 | binding/phase, decisions, limits and render consistency |
| licence-register | 45/45 | current-use register, permissions, independent upstream and cited paths |
| source-activation | 32/32 | permission remains separate from activation/reachability; zero skipped |
| prerequisites | 43/43 | prerequisite and footprint rules, isolated-binding refusal cases |
| replay | 61/61 | sealed deterministic datasets, network guard and fake storage/queue |
| evidence-runtime | 38/38 | local D1 manifest adapters, SQL enum drift and binding isolation |
| ingest-outbox | 42/42 | synthetic outbox replay, duplicate and stale generation behavior |
| reliability-ranking-journey | 31/31 | real v1 handlers over migrated local SQLite, failure injections and digest |

Total: 796 assertions across 18 executed suites (five new checks are in the
#1240 candidate). This count is not the full `npm test` result. The 53
committed SQL files were independently SHA-256 compared to the 53
`status=main` entries of `docs/contract-index.json`: 53 matched, zero
missing, mismatched or unlisted. This does not replace the complete
contract-index test or a remote migration-ledger check.

The local restore CLI returned `passed` with eleven checks. One measured
run was 3.878 ms; this is the fixture only, not an achievable RTO.
Classes 3, 4, 6, 8 and 10 remain unmeasured in that output. The existing
`docs/rehearsals/2026-12-19-restore-local-d1.json` is a separate prior
local Wrangler D1 roundtrip (50 migrations at that revision); S22 has not
rerun that roundtrip or restored an exported operational database.

## Issue-level status (keep open pending the named residual)

| Issue | Verified/observed | Residual |
|---|---|---|
| #114 | Data-plane, evidence, replay, prerequisites, and reliability fixture checks pass. | Child gates, hosted evidence, permitted sources, and isolated load measurements not qualified. |
| #193 | Seven components; data-plane 41/41; cost ceiling recorded. | Retention, gated bindings, source licences and measured cost verdict still need owner decisions/baseline. |
| #194 | #405 and #1067 merged; replay and evidence-store exercised. | Taxonomy v2 call-site disclosure decisions for market sink and chain egress noted by S06; full outbound inventory suite not executed here. |
| #195 | Licence register 45/45; activation 32/32; deferral of 2026-12-15 remains. | Keep numeric fields withheld in absence of affirmative licence rights. No new source selection or agreement; full acceptance review of candidate terms not done. |
| #196 | #929 and #906 merged; evidence-store 72/72 and runtime 38/38. | No hosted evidence/preview bucket or qualified publisher asserted; retention and rights remain owner-gated. |
| #199 | Canonical #332 replay 61/61; network guard, generator and shims exercised. | Entire repository test run with network disabled not executed in this subset; full acceptance review remains. |
| #200 | All 53 current migration file hashes agree with index. | Complete router/table/contract ownership validation and shared runner registration remain with the respective owners; no slot allocated. |
| #202 | Prerequisite test 43/43. | Milestone release records and review decisions still outstanding; no undecided service activated. |
| #531 | #941 merged; restore rehearsal 52/52 and eleven local CLI checks pass. | Approved isolated target, actual export rehearsal, revocation-ledger bucket and owner-approved RPO/RTO baselines. |
| #753 | #925 merged; coverage 44/44 and cross-cutting checks pass. | Real scheduled monitoring integration and design/phone/desktop/accessibility evidence still unverified. |
| #754 | #924 merged; authority 40/40. | Real Worker/Pages GET/HEAD/conditional/download and design frame evidence not qualified by these pure fixture decisions. |
| #755 | #906 merged; restore 20/20, fence 54/54 and evidence-store 72/72. | Separate durable authority and actual mutation-boundary/isolated restore rehearsal not qualified. |
| #756 | #923 merged; five red-to-green regressions in draft #1240. | Real ingest integration, durable dedup and operational redrive window qualification remain. |
| #758 | #922 merged; contention 40/40. | No measured service-lane load, hosted budget, or responsive frame approval. |
| #759 | #1028 merged; real seeded handler journey 31/31, release-gate 24/24. | E7/6 mismatch below, required runner registration, browser and Pages evidence. |

### #759 E7/6: confirmed adapter contract mismatch

A local VM probe passed the real `handleV1` response from `buildV1World()`
to the unchanged `assets/js/research-source.js` live-mode
`DefiResearchSource.rankings({cohort:'fungible'})` function. No browser or
network was used. Expected: successful adapter result with `rows` and
`snapshot`. Observed: HTTP 200, four synthetic data rows, endpoint keys
`data, meta, status, links`; adapter returns `ok:true`, neither
`rows` nor `snapshot`. This is evidence of a local data-contract mismatch,
not a production failure.

Communicated to #759 and #217. Public research/registry owners should reconcile
the adapter/API shape before any live flag is enabled; then test the
390×844, 320×568 and 1440×900 views including keyboard, stale/withheld data,
denied and recovery states. The seeded route suite is currently `deferred`
in the test manifest; registration remains with the shared runner owner.

## Service limits and costs (official pages read 2026-12-21)

These are platform documentation values, not account measurements or new
approvals. The canonical #193 decision and #202 prerequisite register remain
unchanged.

| Component | Selected documented constraints | Engineering consequence |
|---|---|---|
| Workers Paid | 128 MB memory; ordinary per-request CPU up to 5 min and 10,000 default subrequests; see [limits](https://developers.cloudflare.com/workers/platform/limits/). | Budget bounded work independently of the HTTP request's success. |
| D1 Paid | 10 GB per database, 100 bound parameters, 100 KB statement, 1,000 queries per invocation; a batch counts once toward the invocation query limit, but statement limits still apply. See [limits](https://developers.cloudflare.com/d1/platform/limits/). | Record rows, calls and statements separately. Rehearse on scratch only. |
| D1 Time Travel | Minute-granularity recovery window of 30 days Paid or 7 days Free, on supported storage. See [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/). | Window is not an RPO/RTO guarantee; use an independent export and post-restore replay/fencing checks. |
| KV | 25 MiB value; 512-byte key; per-key write rate one per second. See [limits](https://developers.cloudflare.com/kv/platform/limits/). | Cache only; never treat cache as restored authority. |
| R2 | Maximum object 5 TiB; single-part upload 5 GiB; concurrent writes to one key limited to one per second. See [limits](https://developers.cloudflare.com/r2/platform/limits/). | Create-only content addresses and cross-store revalidation; no bucket created. |
| Queues | 128 KB message, up to 100 per consumer batch, retention up to 14 days Paid (Free fixed 24 h), consumer wall time 15 min. See [limits](https://developers.cloudflare.com/queues/platform/limits/). | Retained dedup state must exceed the supported retry/redrive window; hold unknown work. No queue activated. |

The recorded approved $50/month ceiling in #193 is a planning decision,
not permission to spend; Workers Paid's documented base minimum is $5/month
([pricing](https://developers.cloudflare.com/workers/platform/pricing/),
read 2026-12-21). Cost projection remains `not_computed`: no isolated
hosted meter or monthly demand estimate. The provider's Workers spending
limit does not cover all separate products or the base fee; do not interpret
it as the whole-system cap. Never lower evidence retention or bypass licensing
to meet an unmeasured target.

The reviewed `wrangler.jsonc` has Workers/static asset and AI bindings,
two KV namespaces, one D1 binding and four crons, with no configured R2 or
Queues binding in that file. These are repository configuration facts, not
a dashboard inventory. The system must withhold evidence-dependent values
until the required evidence and permission gates pass. Retention, provisioned
isolated resources, storage grants, and real demand/meter readings are unresolved.
All prerequisite rows remain undecided in the reviewed register; owner-operated
nodes must not become an M0–M2 prerequisite.

## Coordination

- Release/CI owner: no changes to required workflow, release paths, runner or
  migration gates. Reconcile the already passing seeded journey registration
  before claiming E7 as a required release signal.
- Ingestion owner (S05): no changes to existing claims, job routes, migrations
  or storage allocations. #1240 is a fixture consumer correction.
- Registry owner (S06): coordinate #194's call sites and #759's reported
  public ranking API/adapter mismatch; exact migration hash evidence is
  verification only.

All issues remain open unless their full acceptance criteria are independently
verified. No production change, purchase, live publication or merge approval
is implied by this record.
