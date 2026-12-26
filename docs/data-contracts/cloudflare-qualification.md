# Cloudflare qualification on fixtures (#712: C1–C5, C7, C9)

Owner issues: #785, #786, #787, #788, #789, #791 and #793, under pilot #712 and delivery #715.

Everything here runs offline, on synthetic fixtures. It grants no production access, spending, outreach or release approval. Nothing is wired into `worker/index.js`, binds a production resource or adds a migration. When a store needs a table, the table is described below as a proposal. Any slot is requested on #200 first.

| Issue | Library | Record | Test |
|---|---|---|---|
| #785 C1 | `worker/lib/network-admission.js` | `docs/decisions/cloudflare-network-admission.{json,md}` | `test/network-admission.mjs` |
| #786 C2 | `worker/lib/gateway-eligibility.js` | `docs/decisions/gateway-eligibility.json` | `test/gateway-eligibility.mjs` |
| #787 C3 | `worker/lib/chain/strict-gateway.js` | `docs/decisions/gateway-method-matrix.json`, `docs/decisions/gateway-qualification-fixture.json` | `test/strict-gateway.mjs` (fixture `test/sim/gateway-fixture.mjs`) |
| #788 C4 | `worker/lib/chain/ingest-outbox.js` | — | `test/ingest-outbox.mjs` |
| #789 C5 | `worker/lib/chain/fork-recovery.js` | — | `test/fork-recovery.mjs` |
| #791 C7 | `worker/lib/position-math.js` | — | `test/position-math.mjs` |
| #793 C9 | `worker/lib/cost-model.js` | `docs/architecture/pilot-cost-profiles.json` (prices from `load-prices.json`) | `test/cost-model.mjs` |

## C1: strict source policy and network admission (#785)

- **Strict policy.** Every hosted service and every chain-read source must be Cloudflare-native. The policy excludes `self_hosted_node`, `external_rpc`, `tunnel_to_third_party_node` and `public_fallback_endpoint`.
  - It is opt-in. `decideSource(record, {mode: "default"})` always answers `default_mode_defers_to_routing_revision`, so the routing revisions of #258 stay unchanged. `routing-policy.js` does not import this module, and a test checks that.
- **The record.** There are exactly 25 production decisions, in the order #785 lists them. Ethereum is `candidate-only` and serves fixtures only; the other 24 are `blocked`. Sepolia and the fixture chain sit in separate test namespaces.
  - A non-Ethereum network can leave `blocked` only through a separately approved `native_source_approval`, with Cloudflare-native source, C2 gates `pass` and C3 qualification `pass`. None exists today.
- **What every decision returns.** Each strict decision returns `requested_source`, `effective_source`, a `reason` from a closed set, `live_ingestion`, `establishes_coverage` and the record revision.
  - The following never select live ingestion or establish coverage: an unknown chain (`unknown_network`), a signed but obsolete revision (`routing_revision_obsolete`), an unsigned revision, a bridge deposit (`bridge_event_not_destination_coverage`), any decision other than `admitted` (`decision_not_admitted`), and a network other than Ethereum without its approved native source (`native_source_not_approved`).
- **A missing revision.** An `admitted` network with no routing revision answers `routing_revision_missing` and stays off. Only a signed, current revision selects a live source.
- **Numeric chain ids.** These match EVM families only, so Aptos's chain id 1 never resolves to Ethereum.
- **Node families.** Running any client counts as node hosting and is excluded on Cloudflare.
  - The RAM, disk, peer-transport, resync and operator fields are `null` / `unverified`. Each vendor link has `checked_on: null`. A reviewer records each figure with a dated link. No figure is taken from memory.
- **Per-network record.** `docs/decisions/network-qualification.{json,md}` joins each decision with its identity, finality, registry row, adapter, evidence and what is missing. `node scripts/validation/network-qualification.mjs --write` regenerates it; `test/risk-release-gates.mjs` fails if it is stale or shows more than its inputs support.
- **Human view.** The `.md` view is generated: `node scripts/network-admission-view.mjs` writes it, and `--check` fails if it is stale.

## C2: Gateway gates and permitted uses (#786)

- **Public record.** It holds only `pass` / `unresolved` / `blocked` per gate, with a reviewer, a review date, an expiry and the condition. It has `activation: "none"` and no quote. A gate carrying any other field fails validation as `private_field`. The private worksheet (grant figures, terms text, account identifiers) stays outside the repository.
- **Silence is never approval.**
  - A gate that is absent, has no reviewer, no review date or no expiry is `unresolved`.
  - A missing quote is cost `unknown`. Zero is accepted only from an explicit, dated, sourced quote given as a decimal string.
- **Five uses.** The uses are `private_review`, `exported_report`, `public_rating`, `institutional_api` and `connected_assistant`. Each is decided only from its own `rights.<use>` gate and the common gates. Blocking one use leaves the other four as they were, and nothing is inherited between uses. Private review does not need the SLA gate.
- **Lapse.** A pass whose expiry has passed is `blocked`; that is the restrictive outcome.
- **Test access.** `test_access` is decided apart from every commercial use. It grants no commercial release, and blocking it does not block a use that passed its own gates.

## C3: strict single-source reads (#787)

- **Construction.** `createStrictReader({adapter, network})` wraps one #212 HTTPS RPC adapter for `ethereum` (`eip155:1`) or `sepolia`. It refuses `url`, `endpoint`, `destination`, `fallback`, `alternates`, `router` and `rpcUrl`. The adapter's identity gate refuses a Sepolia source behind a chain-1 reader.
  - That gate compares the source with the adapter's own network. The reader also compares the adapter's network with its own, so a Sepolia adapter given to an `ethereum` reader answers `wrong_network`. An adapter that cannot name its network is refused.
  - An inherited object name such as `constructor` is neither a network nor an operation.
- **Retries.** These classes are retried on the same source with deterministic, capped backoff: `http_429`, `rpc_rate_limit`, `timeout` and `transport_unavailable`. The default schedule is 250 / 500 / 1000 ms. After the last retry the failure is reported with `exhausted: true`.
  - Every other class is reported at once: `http_200_rpc_error`, `unsupported_method`, `malformed`, `incomplete_history`, `range_too_large`, `wrong_network` and `budget_exhausted`.
  - Every result carries `alternate_provider: false`.
- **Boundaries in the fixture.** History is 128 blocks: lookbacks of 1, 127 and 128 are served, and 129 is `incomplete_history`, whether the gateway refuses or the probed adapter refuses before sending. The other cases covered are a deployment-era read, two incident windows, an empty range, logs before the gateway's log history, and 799 / 800 / 801-block splits.
- **Demonstrated log range.** The #212 probe ladder demonstrates 500 against an 800 limit. `refineLogRange` narrows that by binary search to the observed 800, never wider.
  - The #212 adapter keeps enforcing its own probed value, so reads through a probed adapter page at 500. Feeding the refined value into the adapter's capability row is a follow-up for #212's owner.
- **Pinned reads.** `pinnedRead` reads by hash, then re-reads the height. If the hash changed it refuses the result as `hash_disagreement` and reports both hashes.
  - A pinned read needs a whole-number height. A header for another height, or without a hash, is `malformed`.
- **Paged logs.** The hash at the end of the range is read before the first page and after the last. If it moved, the whole range is refused as `hash_disagreement`, because its pages come from two histories. A log outside its page is `malformed`, and two hashes for one block are `hash_disagreement`. A partial answer reports pages read, not logs read.
- **Proof assurance.** `proofAssurance` returns `independent_consensus` only for a finalized anchor at a known depth from an independent trust domain. An anchor from the same gateway gives `same_source_consistency`. An unknown depth or missing finality gives `unverified`.
- **Method matrix.** The allowlisted methods are `supported` in the fixture column. Receipts, proofs and traces are `refused_by_allowlist`. Every test and mainnet cell is `unverified` with null evidence until the owner approves a live run.
- **Fixture qualification record.** It captures identity, genesis, latest versus finalized, lookbacks, splits, error classes, response sizes, timestamps and usage. The test reproduces it byte for byte (`UPDATE_QUALIFICATION=1` rewrites it). It says it is a fixture.

## C4: coordinator, outbox and watermarks (#788)

- **Coordinator.** There is one coordinator per source and chain. Its generation rises when a new holder takes the lease or the lease expires. The fence token rises on every grant.
  - Settings: 12 s alarm target, 60 s watchdog, 30 s lease.
  - These are starting values to be measured, as are the queue settings below.
- **Write path.** The object goes to create-only, content-addressed storage under the namespace prefix. Then one manifest batch records the manifest (empty windows included), the digest and the pending work. Then a reference is enqueued.
  - The reference holds exactly `chain, generation, block_hash, range, filter_version, op_id, schema`, and must be under 1 KiB.
- **Refused windows.** Each is refused before any object is written.
  - `invalid_window`: an inverted, negative or fractional range, or no block hash.
  - `conflicting_payload`: the block hash is known but the events differ. Both digests and event counts are recorded as a fork signal, routed to source review.
  - `filter_version_changed`: the window was recorded under another filter version. A new filter version uses its own partition, so its events are processed and not taken for a redelivery.
- **Crashes.** The crash points are after the object write, before the enqueue, and after the effect but before the ack. `reconcile` reports orphan objects and sends unsent work once. Effects are keyed by `op_id`, so redelivery is a duplicate, not a second effect.
- **Watermarks.** These are per partition: received, decoded, reconciled and finalized contiguous heights.
  - `advanceRelease` moves only to the finalized watermark.
  - A missing manifest or a gap stops it. An expired writer (`expired_writer`) or an older generation (`stale_generation`) is refused.
- **Queue.** Batches hold 10 messages, with 5 retries, then the dead-letter route. Cloudflare counts retries after the first delivery, so that is 6 deliveries ([pricing](https://developers.cloudflare.com/queues/platform/pricing/), read 2026-12-25).
  - A dead-letter replay needs an actor and a reason, and leaves a receipt.
  - Metrics: bytes, attempts, oldest age, and a simulated CPU counter.
- **Isolation.** A simulated store refuses `published/` keys and any binding name found in `wrangler.jsonc`.
- **Proposed tables (no slot requested yet):**
  - `ingest_manifests (chain, partition, from_block, to_block, block_hash, digest, object_key, op_id, event_count, generation, fence, stage)`
  - `ingest_pending (op_id PK, ref_json, state)`
  - `ingest_effects (op_id PK, applied_at_attempt)`
  - `ingest_replay_receipts (op_id, actor, reason, at, outcome, generation)`
  - Use the Durable Object coordinator storage for the lease and the received windows.
- **Rewind.** `rewindWindows` takes back every window above the common ancestor, so the new branch can be written. Work queued, unsent or dead-lettered for the old branch is refused, in the same generation too. It returns the height to read again from and the applied effects to undo. A finalized window is never taken back: it is refused as `finalized_conflict` and needs quarantine and an independent review.

## C5: fork rewind and isolated backfill (#789)

- **Fork classes.** `classifyFork` returns `shallow_reorg` (ancestor, plus old and new hashes per replaced block), `finalized_conflict`, `unknown_ancestor` or `source_stall`.
  - The second and third are quarantined. `releaseReview` lifts a quarantine only with a reviewer other than the operator who raised it, and refuses one with no recorded raiser.
  - A competing block at or below our own tip is a fork. Every held block above the ancestor is replaced, including those above the incoming height; `new_hash` is null where the new branch has no block yet.
  - A held header that is missing (`held_header_missing`), or a parent the source does not show (`incoming_parent_not_in_source_view`), is quarantined.
- **Rebuild.** `rebuild` replays from the ancestor into generation + 1, writes retractions and reports the affected descendants. Each block must link to the one before it; otherwise the rebuild stops with `unlinked_branch`.
  - `activate` switches the pointer only when the rebuild is complete, every required shard receipt is in, the authority epoch is current and an independent digest agrees. Otherwise the range stays unpublished. A missing epoch is not current, and a candidate planned on an older generation is `stale_candidate`.
  - `admitJob` drops late jobs from an older generation.
- **Range runner.** `runRange` starts at 128 blocks and halves on errors. It splits filters when one block is too large and stops on a gap. An `ok` answer that omits a block, repeats one or adds one from outside the range is also a gap.
  - Every block must link to the one before it, within a page, across pages and after a resume; the checkpoint holds the last hash for that. A break stops the run with `unlinked_branch`, and a checkpoint past the start without a hash is `checkpoint_without_hash`.
  - It suspends under head pressure (forward lag above 64 blocks), and records `no_go` when history cannot be reconstructed.
  - It keeps its own checkpoint. A halfway interruption resumes to the same balances, alert history and generation digest as a clean run.
  - It reports calls per recovered block and replay time.

## C7: exact position measures (#791)

- **What `positionMeasures` returns.** Per-leg assumptions; eligible and weighted collateral; debt; buffer; LTV and weighted threshold (exact fraction and a two-place percentage); and the health factor. The health factor comes as an exact fraction, an Aave V3 style `protocol_wad` (base units at 8 decimals, threshold averaged and truncated to basis points, `percentMul` and `wadDiv` both half-up) and a two-place display.
- **Relation to the threshold.** The relation is decided exactly, so below, at and above can all display 1.00 and still differ.
- **Verified values.** These match an independent BigInt reference in the test:

  | Case | Result |
  |---|---|
  | 12,500 collateral, 8,000 debt, 80% threshold | LTV 64%, HF 5/4, buffer 2,000 |
  | Collateral −15% | HF 17/16, buffer 500 |
  | Collateral −20% | HF 1 |
  | Collateral −25% | HF 15/16 |
  | Collateral −15%, debt +10% | 8,500 against 8,800 |

- **Explicit outcomes.** `unknown_price`, `stale_input`, `duplicate_input` (no double count), `invalid_input` (numbers, zero price), `no_position`, zero debt (HF not defined, `no_debt`), and zero collateral (LTV not defined, HF 0).
- **Shocks.** Any shock given is a shock, including a threshold override of 0. An override outside 0–10,000 whole basis points (`lt_bps_shock`) or a percentage that is not a decimal string is `invalid_input`.
- **Price status.** Only `observed` is computed. `unknown` and `stale` keep their outcomes; anything else, or none, is `invalid_input`.
- **Dust debt.** Debt below one base unit keeps its exact health factor. `protocol_wad` is null with `protocol_reason: "debt_below_base_unit"`.
- **Bases.** A shocked result must be `hypothetical`. `historical` is a separate basis.
- **Persisted revisions.** `reportRecord` and `recompute` persist the methodology version, and refuse to recompute under another version.
- The exact replay reference proposed in PR #704 (`validation/lib/liquidation-reference.js`) can be added as a second reference once it lands.

## C9: 36-month economics (#793)

- **Profiles.** Development, initial, medium and high profiles, each with growth and a ramp start, plus a zero-credit case, a delayed ramp and a synthetic capped, expiring grant.
- **Reconciliation.** Monthly, annual and three-year totals reconcile before and after credits, and `reconcile` lists any break.
- **Currency.** USD/CHF needs a dated rate; without one, the CHF figures are not computed.
- **Prices.** Prices come only from the owner-dated `load-prices.json`. Any meter without a dated price there (Durable Objects, Queues, Workflows, R2, RPC, logs, AI, browser rendering) is a named variable, and makes the total a lower bound.
- **Unstated usage.** A meter a profile does not mention is not a meter at 0. It is listed in `unstated_units`, its line is null and the total is a lower bound. Today every committed profile leaves out 12 of the 21 meters, storage, CPU and logs among them.
- **Unit costs.** Unit costs cover 1,000 wallet scores, a protocol assessment, a monitored wallet-month and a Pro report. A unit that uses an unpriced meter is `unknown`; its known part is still reported.
- **Not yet measured.** `storageWorkload` gives repeatable operation counts for bounded D1 projections against partitioned R2 scans. Latency, storage high-water mark, queue age, calls per block, retry amplification and restore time stay `not_measured` until the isolated run (#80, #203).
- **Thresholds.** The pause and shard thresholds are proposals, each with a rollback condition.

## Not in this slice

- C6 (#790), C8 (#792), C10 (#794), C11 (#795) and C12 (#796).
- Any live Gateway call, credential, binding, migration or route.
- Owner actions: these are listed on #200 with their steps.
