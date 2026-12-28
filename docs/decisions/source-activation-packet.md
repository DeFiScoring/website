# Source activation: owner decision packet

**Status:** open. No source is enabled and nothing is purchased. D05 and D11 are undecided.
**Record:** `docs/decisions/source-activation-packet.json` (`source-activation-packet/1`, revision 2026-12-23.1). This page is its human view.
**Gate:** `worker/lib/source-activation.js`. **Suite:** `test/source-activation.mjs`.
**Issues:** #195, #712, #785–#796.

The packet builds on S13's decision records in PR #884:
- `docs/decisions/cloudflare-network-admission.json`;
- `gateway-eligibility.json`;
- `gateway-method-matrix.json`.

It also uses the licence register on main. Where those files exist, the suite cross-checks the packet against them. Otherwise it skips those checks and says so.

## 1. Source-policy decisions the owner must make (task 1, #785)

The owner answered ten decisions on 2026-12-23. **A date means answered, not permitted.** The record's `effect` field says which, and the gate blocks on an answer that withholds. D02, D03, D04, D06, D07 and D09 permit; D01, D08, D10, D12 and D13 withhold.

| Id | Record on | Decision | Answer | Still missing |
|---|---|---|---|---|
| D01 | #195 | Keep the licence deferral, or select a licensed primary and an independent corroborating source. | **Defer** (2026-12-15) | — |
| D02 | #785 | Adopt the strict Cloudflare-native policy for pilot ingestion as an opt-in mode. | **Adopted for the pilot.** The #258 default is unchanged. Which sources each rating may use outside the pilot: [rating-source-modes.md](rating-source-modes.md), proposed | — |
| D03 | #785 | Sign the 25 network decisions. | **Signed as recorded.** Ethereum candidate-only, 24 blocked | — |
| D04 | #785 | Record the node-family figures from dated vendor links. | **Not applicable:** node hosting is unsupported on Cloudflare | — |
| D05 | #786 | Set the 15 Gateway gates to pass or blocked, each with a reviewer, a review date and an expiry. | open | the private worksheet |
| D06 | #787 | Approve a Sepolia test-access endpoint. | **Approved for Sepolia only** | the `test_access` gate; the owner creates the endpoint and its secret |
| D07 | #787 | Approve the finality rule. | **Finalized tag, Ethereum only.** A source without the tag publishes nothing | the lag measurement; the registry row. Other chains are deferred until each has an approved data source |
| D08 | #787 | Decide whether receipts and `eth_getProof` enter the strict allowlist. | **Receipts only.** No proof-backed claims | live matrix cells; a typed receipt read |
| D09 | #712 (#80) | Approve the isolated environment. | **Approved in principle.** Nothing provisioned | the owner provisions it, within D10 |
| D10 | #793 | Set spending ceilings, record a dated USD/CHF rate and price the undated meters. | **Ceiling zero:** no paid usage. USD only; CHF unavailable | an RPC price and the unstated meters |
| D11 | #712 (#109) | Turn on `INGEST_ENABLED` and the cron. | open (off) | D05, D10 and the S03 sign-off |
| D12 | #794 | Clear a source and a budget for a real 180-day cohort run. | **Synthetic only** | — |
| D13 | #712 | Admit named deployments, each with a rollback record. | **None admitted** | — |

## 2. Evidence for each of the 25 admission decisions (task 2)

The 25 decisions are:
- **Ethereum:** candidate-only, reason `candidate_not_admitted`.
- **Blocked**, reason `no_cloudflare_native_source`: Arbitrum One, Base, BNB Smart Chain, Solana, Polygon PoS, OP Mainnet, Avalanche C-Chain, Sui, Aptos, Bitcoin, Cosmos Hub, TON, TRON, Hyperliquid, Plasma, Monad, X Layer, Gnosis, Mantle, Unichain, Linea, Scroll, Stellar and XRP Ledger.

The evidence each network needs to move is below. The packet's `networks` table lists it per network, and the definitions are in its glossary.

| Evidence | What counts |
|---|---|
| `cloudflare_native_source_approval` | An approved Cloudflare-native read source for the network. Every blocked network needs this first. None exists today apart from the Ethereum Gateway candidate. |
| `chain_identity_pinned` | Chain id and genesis hash, read twice and matched to a published reference, with the date read. Ethereum has these in the record (fixture only). |
| `gateway_gates_pass` | All C2 gates pass, with reviewer, date and expiry, and none lapsed. |
| `c3_read_qualification_pass` | The method matrix's test column is filled from the test chain, then the mainnet column. Each cell links to a dated record. |
| `finality_policy_approved` | D07, plus the observed latest-to-finalized lag over at least a week. |
| `history_depth_measured` | The oldest block each method answers, set against what each use needs. |
| `rights_by_use_confirmed` | Each of the five uses is pass or blocked, with no inheritance between uses. |
| `cost_status_known` | A dated quote, a recorded grant, or "unpriced" with a ceiling of zero. |
| `reviewer_signed` | Reviewer role and date on the record. |

## 3. Reachability is not permission (task 3)

`evaluateSource` reports three things separately:

| Axis | Source of truth | Consulted for |
|---|---|---|
| reachability | measured or `unverified` | reporting only |
| permission | licence register (#195) per channel, and the Gateway rights gate per use (#786) | whether a use or channel may rely on the data |
| activation | admission decision, every gate the use needs (passed, reviewed and unexpired), and the six owner decisions D02, D03, D05, D07, D10 and D11 | whether live ingestion may start |

Nothing passes by being absent. A missing packet, decision or gate blocks, and so does a decision dated in the future or not by a real day, a gate without a reviewer, review date or expiry, and two records of one gate.

The suite shows the following:
- With every condition met, permission and activation come out the same whether the source is `reachable`, `unreachable` or `unverified`.
- A reachable source whose licence is under review is neither permitted nor activatable.
- Run against today's register, admission record, gates and packet, the gate blocks activation and names each blocker.

Every one of the 10 register sources has `channels_permitted_today: []` and `activation.allowed: false`.

## 4. Gateway eligibility packet (task 4, #786)

For each of the 15 gates, the owner checks the item below privately. The public record holds only the status (`pass`, `blocked` or `unresolved`), the reviewer role, `reviewed_on` and `expires_on`. Figures, terms text and account identifiers stay in the private worksheet. **Do not purchase or activate anything.**

| Gate | Check privately | If not passed |
|---|---|---|
| account_region_eligibility | Plan and region listed as eligible, on a dated page or in writing | activation blocked |
| upstream_dependencies | Which node operators or clients serve the Gateway; "not disclosed" keeps it unresolved | activation blocked |
| subscription_terms | Term, renewal and cancellation | activation blocked |
| grant_terms | Currency, term, balance, expiry, products, caps and overage (figures stay private) | activation blocked |
| archive_routing | Whether history is served, and the oldest block per method | activation blocked |
| rate_response_limits | Rate, log-range and response-size limits, in writing | activation blocked |
| support | Channel and response time | activation blocked |
| recovery | Incident notice and recovery commitments | activation blocked |
| availability_sla | A written commitment (marketing text does not count) | activation blocked |
| rights.private_review | Internal analysis permitted | that use stays blocked |
| rights.exported_report | Derived figures in a delivered report | that use stays blocked |
| rights.public_rating | Derived figures on a public page | that use stays blocked |
| rights.institutional_api | Derived figures through the paid API | that use stays blocked |
| rights.connected_assistant | Derived figures through an AI connector | that use stays blocked |
| test_access | A Sepolia test endpoint and credential, separate from commercial use | fixture columns only |

A lapsed gate is treated as blocked. A rights gate covers its own use only.

## 5. Uses, archival limits and costs for the candidate path (task 5)

The candidate path is the Cloudflare Ethereum Gateway, the only candidate under the strict policy. Four paths are excluded by policy: a self-hosted node, an external RPC, a tunnel to a third-party node, and a public fallback.

| Use | What it needs | Allowed | Archival limit | Cost |
|---|---|---|---|---|
| private review | the cutoff block of each assessment; C6 replays a 1,000-block window | unresolved | unverified | unknown: no quote, `rpc_calls` unpriced |
| exported report | the report cutoff and the position's history | unresolved | unverified | unknown |
| public rating | the rating window (180 days for C10, about 1.3M blocks of logs) | unresolved | unverified | unknown |
| institutional API | as public rating, and near-head freshness (C8 delays of 12–300 s) | unresolved | unverified | unknown; scales with monitored positions |
| connected assistant | as institutional API | unresolved | unverified | unknown |

The table states what each use needs. It states no vendor term. The owner fills the last three columns from the private worksheet, as statuses only.

## 6. Pinned-read assumptions (task 6, #787)

| Id | Assumption | Status |
|---|---|---|
| A1 | Chain id and genesis match before any read is used | fixture-tested (#884) |
| A2 | State reads name the block by hash | fixture-tested |
| A3 | The hash is re-read after the state read; a mismatch refuses the result | fixture-tested |
| A4 | Latest and finalized are read separately; "finalized" comes only from D07 | rule approved for Ethereum (D07); lag not measured |
| A5 | Log ranges stay within the demonstrated maximum (fixture: 800) | fixture-tested; live unverified |
| A6 | A lookback past 128 blocks needs archive routing; without it, block 129 is `incomplete_history` | fixture-tested; live unverified |
| A7 | One source per network; bounded retry and no re-routing | fixture-tested |
| A8 | Empty logs count as an answer only inside demonstrated history | fixture-tested |
| A9 | Receipt joins need `eth_getTransactionReceipt`, now allowed. Proofs need `eth_getProof`, which is refused and no longer in the Ethereum record | resolved by D08 |
| A10 | A replay reads only its stored manifest | fixture-tested (`lending-pilot`) |

## 7. Evidence for "finalized" and "proof-backed" (task 7)

| Level | May claim | Evidence required | Today |
|---|---|---|---|
| observed | value at block B with hash H | A1, A2/A3 and the read time | claimable on fixtures |
| finalized | B is final under the approved rule | observed evidence, B ≤ the finalized head read in the same session, the canonical hash at B re-read after finality, and D07 | **not claimable:** no live finalized read or lag measurement |
| same_source_consistency | a proof agrees with a header from the same gateway | `eth_getProof` allowed (D08), the proof verified against the stateRoot of pinned H, and a known depth | **not claimable:** method refused |
| independent_consensus | the value is proven against a finalized header from an independent trust domain | the above, plus an anchor from a light client or a second admitted source | **not claimable** under a single-source policy |

These levels match `ASSURANCE` in #884's `strict-gateway.js`. A proof anchored to the same gateway proves only self-consistency.

## Cost categories (for #793)

The probes found that the #793 model has no roll-up by category. The packet proposes a map that assigns each of the 21 meters exactly once:

| Category | Meters |
|---|---|
| storage | D1 and R2 storage, R2 class A |
| replay | batch compute, Workflow steps |
| API | Worker requests and CPU, KV, D1 reads, bandwidth |
| report | browser seconds, R2 class B, AI |
| shared ingest | DO, queues, D1 writes, RPC calls, logs, analytics |

`rpc_calls` is shared between forward ingestion and replay. A replay-only vector would count its calls separately, using C5's calls per recovered block.

## How a decision is recorded

The owner records each decision on the issue named in "Record on", with the date and the chosen option. A follow-up change then sets `decided_on` and `current` in the JSON, and the suite checks the result.

None of these steps enables a source. D11 is the only switch, and it waits on D02–D10.
