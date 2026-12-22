# Decision package: compute and analytical storage outside Cloudflare (#528)

**Status:** decided 2026-12-19 by the designated owner (package proposed 2026-12-15). Nothing is purchased, signed, configured or switched on by this record. Register: [`prerequisites.json`](prerequisites.json) rows `outside-cpu-batch-compute`, `outside-accelerator-compute` and `outside-analytical-store`, all `undecided`. Sits beside the data-plane decision of #193 ([`data-plane.md`](data-plane.md)).

**Decision:** stay on option (a), in-repository tooling, CI and Cloudflare-hosted jobs; revisit when a measured run exceeds it. No measured workload today needs any of the three rows, so all three stay `undecided` in the register and none is approved. Reopening any of them needs the evidence listed for that option below and a new dated decision.

## Register rows

| Row | Without it | Consumers |
| :--- | :--- | :--- |
| `outside-cpu-batch-compute` | In-repository JavaScript, CI and the local runner of #529 | #528, #529, #516, #509 |
| `outside-accelerator-compute` | No accelerator-dependent family is admitted (#516 entry table keeps them `gate_unmet`) | #528, #516 |
| `outside-analytical-store` | History scans limited to D1 and the evidence store (#196); offline point-in-time archives (#245) | #528, #203, #248 |

No row blocks an M0–M2 issue: every consumer relation is `later`. `test/prerequisites.mjs` enforces that.

The advanced-method entry table (#516, [`advanced-model-entry.json`](../models/advanced-model-entry.json)) proposes one combined row, `outside-compute-model-research`. This record splits it into `outside-cpu-batch-compute` and `outside-accelerator-compute`, because the evidence that would justify each differs (option b versus c below). When the owner rules on these register rows, the entry table's proposed row is retired in their favour; until then both describe the same undecided need and neither blocks M0–M2. The table's other proposed row, `position-level-lending-data` (#509), is a data row, not a compute row, and stays with #202.

## Questions sheet

Each answer cites a measurement, or is the placeholder "to be set after baseline measurement" with the issue that measures it.

| Question | Answer | Source |
| :--- | :--- | :--- |
| Runs per month, by kind | To be set after baseline measurement | #248 (walk-forward runs), #529 (run manifests record every run) |
| Acceptable completion time | To be set after baseline measurement | #254 |
| Peak concurrent runs | To be set after baseline measurement | #529 |
| Memory per run | Measured on synthetic jobs only: GARCH(1,1) fit about 50 MB process peak in JavaScript, about 143 MB in Python; the #529 rehearsal job about 48 MB peak, under 1 ms run time | `docs/models/toolchain-decision.md` (#530 spike); `node scripts/compute/rehearsal.mjs` |
| Run time per estimator | Synthetic only: GARCH(1,1) fit about 13–19 ms per series of 2,000 returns | #530 spike |
| Regions and data residency | Not decided; owner question | #528 |
| Public chain data only, or customer portfolios too | Public chain data and synthetic data only until the data-processor checklist below is complete | this record, standing rule |
| Availability and recovery by access class | To be set after baseline measurement | #223 |
| Dedicated or shared hardware | Not needed for any measured run | — |
| Spend ceiling and cost per run | Owner question; no price is asserted here | #528 |

No measured run is real-data: every figure above comes from synthetic fixtures. They show only that the estimators in use today are far inside a single Worker-adjacent process, not what a production cohort run costs.

## Options and the evidence that would decide each

| Option | Evidence required before it can be chosen | Present today? |
| :--- | :--- | :--- |
| (a) In-repository tooling, CI and Cloudflare-hosted jobs | None; default while no measured run exceeds it | Default |
| (b) Managed CPU batch (Cloudflare Containers, or an outside provider) | A named workload whose measured time or memory does not fit (a); the run manifest and result envelope rehearsed on a local runner (#529) | Rehearsal: yes (synthetic, in-memory store). Workload that does not fit: **none** |
| (c) Accelerator compute | (b), plus the same job and dataset benchmarked on CPU and accelerator with run time, peak memory and cost per completed run | No |
| (d) Self-managed orchestration cluster | Deferred. Reopen only if (b) is adopted and its measured queueing or concurrency limits are exceeded | No |
| Analytical store | D1 size and scan figures from #203 against the limits recorded in #193 | No (#203 not run) |

Option (a) is the recorded choice (2026-12-19). No other option is chosen.

## Candidate providers (candidates only)

The owner's primary-source evidence on #528 (retrieved 2026-12-14) records Cloudflare Containers as generally available, which places a CPU batch candidate inside Cloudflare. Its published limits and prices are kept on the issue, not here, and are not commitments. Providers named in the Cloud and GPU Infrastructure Blueprint are to be listed by the owner with terms link and date read when (b) or (c) is considered. None is pre-selected, and this repository asserts no price, quota or capacity figure.

| Candidate | Terms link | Date read | Open questions |
| :--- | :--- | :--- | :--- |
| Cloudflare Containers | [Developer Platform service-specific terms](https://www.cloudflare.com/service-specific-terms-developer-platform/) and [master agreement index](https://www.cloudflare.com/legal/terms/) | 2026-12-21 | Whether the governing account agreement permits the proposed workload and whether measured batch jobs fit |

## Data-processor checklist (before non-public data leaves Cloudflare)

Contract; processing location; retention; sub-processors; incident notification; deletion on termination; access logs. Until a provider passes this checklist, only public chain data and synthetic data may be sent to it.

## Standing rules

- No key, seed phrase or signing material is ever sent to a compute job.
- Request handlers and scheduled jobs run no unbounded numerical work.
- No contract, quotation or account identifier is committed to this public repository.

## What remains open

1. The residency and spend questions stay open; they matter only when a row is reconsidered.
2. If (b) or (c) is reconsidered: list candidates with terms link and date read, and attach the measured run that does not fit (a).
