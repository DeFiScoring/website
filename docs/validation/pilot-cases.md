# Pilot validation cases (#580)

Status: draft, slice A of #580. Every case is **synthetic**. The owner's pilot case list and the 189-record register are in an external spreadsheet, not in the repository. Until that list is exported (slice B), the cases here stand in for it, built from existing offline fixtures. Nothing here describes a real asset, issuer, venue, transaction or protocol. No result is production performance.

- Cases: [`validation/fixtures/pilot/cases.mjs`](../../validation/fixtures/pilot/cases.mjs), version `pilot-cases/0.1.0`. The file holds **12 pilot cases**. The test checks that count against the file and against this page.
- Runner: [`validation/lib/pilot.js`](../../validation/lib/pilot.js). It produces a `pilot-report/1` document and imports no Worker code, because the class evaluators are passed in.
- Test: [`test/validation-pilot-cases.mjs`](../../test/validation-pilot-cases.mjs), run with `node test/validation-pilot-cases.mjs` or `node validation/run.mjs`. Registration in `test/run.mjs` is requested on #200.

## What a case states

| Field | Meaning |
| :--- | :--- |
| `source` | The fixture the case is built from, and what was added to it |
| `as_of` | The evaluation time (ISO, with zone) |
| `data_label` | `synthetic` or `recorded`. A case without a label is refused. |
| `applicability` | `applicable` with the class model (`stablecoin`: `evaluateStablecoin`, `rwa`: `evaluateRwa`, both with fixture parameters), or `not_applicable` with the reason |
| `required_inputs` | Each input is `available` with its source, or `unknown` with a reason. An unknown input never has a value. A `0` is refused. |

## Report rules

- Each case gives one line, with its `data_label` and a status: `evaluated`, `unknown` or `not_applicable`.
- **Unknown.** An applicable case with any unknown required input is not evaluated. It is counted under `unknown.records`, and each missing input is named under `unknown.inputs`. It enters no metric. The test checks that removing such cases leaves the metrics identical, and that adding one raises only the unknown count.
- **Metrics** are computed over evaluated lines only: records, checks passed and failed, and counts by class, topic and label. There are no thresholds. Each check compares against values stated in its case.
- A not-applicable line keeps its reason, and lists any input it records as unknown. It is not counted under `unknown`.
- The report carries a content hash. A rerun, or the cases in reverse order, gives the same hash.

## Cases

| Case | Topic | Class | Check (expected values stated in the case) |
| :--- | :--- | :--- | :--- |
| `pilot.sc.future_depeg_after_as_of` | future-data exclusion | stablecoin | Prices dated after as-of do not change the evaluation. |
| `pilot.sc.restated_price_after_as_of` | replay after restatement | stablecoin | Prices are read through the walk-forward as-of view from `pit-archive/1` entries. A restatement ingested after as-of leaves the decision at as-of unchanged, and is visible at the replay time. |
| `pilot.sc.freeze_log_redelivered` | duplicate on-chain logs | stablecoin | The same chain, transaction hash (in any letter case) and log index count as one observation: 3 deliveries give 2 logs and 1 duplicate. Redelivering everything again changes nothing. |
| `pilot.sc.stale_price_at_observation` | stale price | stablecoin | The last price is 10 h before as-of, against a 6 h limit. Peg stress is `stale`, with no severity, dated at the last observation. |
| `pilot.rwa.shared_issuer` | issuer grouping | rwa | Two subjects of one issuer form one group: 3 subjects, 2 independent issuers. A subject with no issuer is listed apart. |
| `pilot.sc.redemption_queue` | redemption queue | stablecoin | Liquid 1,000,000 less requests queued at as-of (300,000 + 50,000) gives 650,000 available. A request settled before as-of is not queued. A request made after as-of is invisible. |
| `pilot.sc.reserve_attestation_unknown` | missing input | stablecoin | `reserve_attestations` is unknown, so the case is not evaluated. |
| `pilot.rwa.issuer_unknown` | missing input | rwa | `entities.issuer` is unknown, so the case is not evaluated. |
| `pilot.sc.crypto_redemption_queue_unknown` | redemption queue | stablecoin | `redemption_queue.liquid` and `.requests` are in no fixture, so the case is not evaluated. |
| `pilot.sc.yield_wrapper` | — | not applicable | Yield-bearing wrapper, routed to #191 |
| `pilot.rwa.tokenized_equity` | — | not applicable | Structure not yet researched |
| `pilot.protocol.tvl_missing` | — | not applicable | No class model consumes protocol TVL. `tvl_usd` is recorded as unknown. |

Hand count: 6 evaluated, 3 unknown (4 named inputs, one each), 3 not applicable. Each topic check has a variant in the test that must fail. For example, the same future prices dated before as-of do change the result.

## Findings

- **Duplicate logs reach the evaluator as separate events.** `evaluateStablecoin` counts every freeze event it is given, so three deliveries of two logs give `events_in_window: 3`. The pilot deduplicates logs before evaluation (`dedupeLogs`). Any real log ingestion needs the same key: chain, lower-cased transaction hash and log index. This is recorded here and not changed.
- **Missing TVL is stored as 0.** `worker/lib/protocols.js` stores a missing upstream `tvl` as `0`. #580 item 3 proposes a change there. It is not made here, and the pilot case records the input as unknown.

## Not done here

- The real pilot list (slice B), and suite registration (#200).
- The TVL default, and PR #399.
