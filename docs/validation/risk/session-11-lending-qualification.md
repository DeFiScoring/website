# Session 11 · Cloudflare lending qualification

Reviewed 2026-12-21. Baseline `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. Scope is public documentation and synthetic fixtures.

**Recommendation — narrow to offline Ethereum Aave V3 Core research.** Continue checking data contracts, deterministic replay and numeric boundaries. Keep licensed shadow measurements, a restricted pilot and external production gated. Keep Morpho as an isolated feasibility fixture. The generated [review record](../../decisions/ethereum-pilot-decision.json) is unsigned and remains `not_yet_decidable`.

Reassess once source and platform access, permitted uses and spending caps are affirmatively recorded. Reassess by 2027-01-15 if still pending. Stop qualification for a deployment if a finalized checkpoint conflicts, a required history interval cannot be recovered, its contract or oracle revision is unknown, or the applicable rights or cost cap lapse. Reopen that deployment only after the responsible reviewer clears the specific failure and the same reproduction passes.

## Source and service diligence

| Evidence | Public documentation read on 2026-12-21 | Qualification consequence |
|---|---|---|
| Gateway availability and network scope | [Gateway availability](https://developers.cloudflare.com/web3/ethereum-gateway/) lists usage-based billing. [Supported networks](https://developers.cloudflare.com/web3/ethereum-gateway/reference/supported-networks/) lists Ethereum mainnet and Sepolia. | Product availability establishes neither an account quote nor test access. The [admission inventory](../../decisions/cloudflare-network-admission.md) retains Ethereum candidate-only, 24 other production candidates blocked, and independent namespaces for Sepolia and fixtures. |
| Pinned RPC, history and proofs | [Gateway node types](https://developers.cloudflare.com/web3/ethereum-gateway/concepts/node-types/) describes archive routing for five named state methods when the number is older than the most recent 128 blocks or the tag is `earliest`. The [method list](https://developers.cloudflare.com/web3/ethereum-gateway/reference/supported-api-methods/) includes `eth_getProof`, limits log and trace ranges to 800 blocks, and caps trace count at 200. | Per-method deployment-era depth, `requireCanonical` support, finality freshness and old proofs still need an approved test. A proof anchored to the same Gateway's block root does not supply an independent consensus view. See the [fixture/test/mainnet matrix](../../decisions/gateway-method-matrix.json). |
| Terms and licensing | [Public distributed Gateway terms](https://www.cloudflare.com/distributed-web-gateway-terms/), [Cloudflare agreement index](https://www.cloudflare.com/legal/terms/), [Aave V3 Origin license](https://github.com/aave-dao/aave-v3-origin/blob/main/LICENSE) and [Morpho Blue license](https://github.com/morpho-org/morpho-blue/blob/main/LICENSE). | Verify the license for the exact reviewed contract and ABI revision, plus the terms applicable to the selected source and account. The code licenses establish no rights for the data and outputs assumed by the pilot. Private review, reports, ratings, institutional API and connected assistants need separate decisions. |
| Workers and D1 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) lists 128 MB per isolate and 10,000 subrequests per paid invocation. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) lists 10 GB per paid database, 1,000 queries per paid invocation, 100 bound parameters and 30 seconds per SQL query. | Use bounded projection queries and shard before capacity limits. Measure per-invocation CPU, scanned rows and request amplification under load. |
| Durable Objects and Queues | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) and [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/). | The fixture batch of 10 and 5 retries are starting settings. Queues meters 64 KB increments per operation, including message overhead. Measure occupied time, retries, oldest age, message bytes and dead-letter load. |
| R2 and bounded compute | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) distinguishes operation classes and subscriber-dependent 2027 storage rate dates. [Containers limits](https://developers.cloudflare.com/containers/platform/limits/) lists a standard-4 instance with 4 vCPU, 12 GiB of memory and 20 GB of disk. | Specify the applicable R2 rate schedule and retention before forecasting hosted storage. Consider Containers only for bounded temporary work with a measured need. Node databases and accelerator workloads remain outside the pilot. |

No account entitlement, grant, SLA, underlying Gateway provider, purchase authorization or data-rights decision was verified. C2 remains unresolved with distinct expiry-reviewed fields in the [Gateway eligibility record](../../decisions/gateway-eligibility.json).

## What runs now

| Issue | Verified fixture or existing decision | Remaining qualification gate |
|---|---|---|
| #528 | Owner's recorded choice is in-repo tooling, CI and Cloudflare-hosted jobs. Three outside-compute rows remain undecided without blocking M0–M2. | Reopen only with a measured workload, residency review and approved financial scope. |
| #529 | Local runner imports deterministic hashed results through the in-memory adapter and records time and peak memory. | D1 and artifact-store adapter rehearsal, migration allocation and internal import integration remain open. The fixture grants no outside compute access. |
| #530 | Owner accepted Node/JavaScript. Offline spike reproduces its figures. Python reference work is deferred and stays off request paths and CI. | Reopen only for a method that needs a pinned independent reference or measured workload. |
| #785–#787 | Strict source policy, private-gate simulation and pinned reads pass the local suites. | Named reviewer, current rights, accepted budget and authorized Sepolia and mainnet method evidence. |
| #788–#789 | Contiguous cursors, crash/retry reconciliation, isolated backfill and fork quarantine pass on fixtures. | Measured calls per recovered block, CPU, queue age, replay time and expiry-fenced checkpoints on authorized isolated bindings. |
| #790–#791 | Aave V3 Core fixture reconstructs positions at one block, checks rounding and verifies LTV 64%, HF 1.25, and exact shocked threshold boundaries. | Match pinned calls and event replay against the approved deployed implementation, reserves and oracle revision. |
| #792 | Quiet, oracle-cap and stressed fixture runs exercise shared repricing, periodic baselines, duplicate messages and stale/retracted observations. | Licensed historical incidents and transport/delivery measurements. |
| #793 | Public operation rates, 36-month synthetic projections, and the isolated storage comparison below. | Real storage retention and occupancy, RPC rates, queue/replay measurements and uncertainty at each scale. |
| #794 | 180-day preregistration replayed over a reduced synthetic slice. Missing residual debt stays unknown and expands the upper bound on affected positions. Changed preregistration content is refused. | Source and budget clearance, a complete lawful historical cohort, second-reader empirical reconciliation and reviewer sign-off. |
| #795–#796 | Morpho isolated-market and vault fixtures reconcile interest, shares and exposure without counting the same position twice. Hub/spoke and hook fixtures withhold across unknown revisions. | Distinct admission for each implementation, market, vault and hook, with provenance and reconciliation for the exact deployment. |
| #712, #832 | Decision packet covers the 25 candidates and separate test scopes. | Independent reviewer signature, buyer evidence, licensed data, hosted measurements and scoped release decision. |

The local numeric spike and compute rehearsal do not measure a real cohort. An offline run needs a versioned manifest, visible data rights and cutoff, the model and code revision, exact input and output digests, deterministic seed and parameters, an environment digest, a time and memory budget, and import verification. Imported artifacts require the separate model transition before anything can publish.

## Local D1 and R2 comparison

Run `node scripts/validation/lending-storage-bench.mjs` under Node 22 after `npm ci`. The harness uses fresh Miniflare bindings, a D1 primary-key projection, R2 JSON partitions of 8,192 rows, and an empty second D1 database for reconstruction. It checks exact counts and sums for 40 deterministic, 128-row query windows per profile. It reports binding round-trip timings on the local machine. Restore timing reconstructs the complete projection from R2 and the harness reconciles it against the original. Local p95 is unsuitable as a hosted SLA.

Observed run on Node v22.24.0 with the repository lockfile. Times in milliseconds.

| Profile | Rows | R2 objects | Stored R2 bytes | Indexed D1 p50 / p95 | R2 p50 / p95 | Rebuild ms |
|---|---:|---:|---:|---:|---:|---:|
| development | 10,000 | 2 | 29,066 | 11.335 / 17.462 | 12.513 / 19.028 | 63.976 |
| initial | 100,000 | 13 | 290,734 | 13.026 / 21.17 | 13.718 / 22.498 | 447.452 |
| medium | 300,000 | 37 | 872,200 | 12.023 / 17.862 | 14.618 / 23.236 | 1345.615 |
| high | 1,000,000 | 123 | 2,907,333 | 10.976 / 17.478 | 12.318 / 25.446 | 4678.045 |

Use bounded D1 projections for interactive reads and partitioned R2 for evidence retention and off-path reconstruction. The comparison records D1 rows read and R2 bytes fetched. It does not measure cloud storage overhead, service p95, queue backlog, calls per block, or retry amplification. The local retained volume is one complete synthetic fixture per profile with no expiry, separate from the 36-month sales and operating scenarios. For a hosted trial, run the same scope at the four scales and record active storage high-water marks, actual retention, retries and growth. Pause or shard when the currently proposed fixture guardrails are exceeded, then rehearse rollback to the last reconciled generation.

## 36-month cost scenarios

Amounts in USD. The data below are the known components of the scenarios with no credits, followed by the known net component under a synthetic $500 credit expiring after month 12. They exclude unquoted RPC fees and omit unmeasured usage such as actual R2 storage retention and occupied Durable Object time. Monthly state, annual totals, credit expiry, lower bounds and marginal units are reproducible through `node test/cost-model.mjs`, [load prices](../../architecture/load-prices.json) and [profiles](../../architecture/pilot-cost-profiles.json). Allowances are applied once per modeled month. Actual remaining account allowances are unverified.

| Profile | Year 1 | Year 2 | Year 3 | 36-month known gross | 36-month known net with synthetic credit |
|---|---:|---:|---:|---:|---:|
| development | 60.00 | 60.00 | 60.00 | 180.00 | 120.00 |
| initial | 73.32 | 130.05 | 276.09 | 479.45 | 406.13 |
| medium | 341.92 | 630.90 | 1,263.91 | 2,236.73 | 1,894.81 |
| high | 2,213.11 | 3,469.88 | 5,261.82 | 10,944.82 | 10,444.82 |

## Reproduction

Use a clean checkout, Node 22 and the lockfile. The numbered suites cover admission, reads, crash and fork behavior, exact numeric fixtures, economics and the reviewer gate.

```sh
npm ci
for suite in prerequisites validation-toolchain-spike compute-run gateway-eligibility strict-gateway ingest-outbox fork-recovery position-math qualification-gaps lending-pilot cost-model risk-release-gates; do
  DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs "test/$suite.mjs" || exit
done
node scripts/compute/rehearsal.mjs
node scripts/validation/lending-storage-bench.mjs
node scripts/validation/pilot-decision.mjs
```
