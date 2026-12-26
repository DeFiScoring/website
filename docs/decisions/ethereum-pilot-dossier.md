# Ethereum pilot: go, narrow or stop dossier (#832, #712)

Prepared 2026-12-23 for a reviewer. **Unsigned: the recorded outcome is `not_yet_decidable`.** This page authorizes no spending, live read, deployment or launch. The machine-readable record is [`ethereum-pilot-decision.json`](ethereum-pilot-decision.json).

## Direction, not a signature

The owner gave the direction *narrow* on 2026-12-23. The evidence below supports it. The record stays unsigned until a named reviewer signs.

**Narrow:** keep Ethereum on synthetic fixtures, and allow Sepolia test reads once the `test_access` gate passes and the owner has created the endpoint.

| Option | What the evidence says today |
|---|---|
| Go | Refused by the checker. Seven of the eight acceptance lines have fixture evidence only, one is blocked, and none is independently verified |
| **Narrow** | Supported. It costs nothing, and Sepolia would give the first real measurement |
| Stop | Also open to the reviewer. Nothing is live, so stopping leaves nothing to undo |

## Owner decisions that bind the pilot (2026-12-23)

- Ethereum is a candidate only. The other 24 networks are blocked, each with a [condition to reopen](network-qualification.md).
- Test access is for Sepolia only.
- Finalized Ethereum reads and receipts are approved uses. `eth_getProof` is refused.
- The spending ceiling is zero. Costs are in USD only, and CHF is unavailable (D10).
- Node hardware figures are not applicable, because nodes can't be hosted on Cloudflare (D04).
- Evidence stays synthetic, and nothing is deployed.

A dated answer that says no blocks activation the same way an open question does. A missing, future-dated or repeated record blocks too, and so do two records that disagree ([packet](source-activation-packet.md)).

## What was shown, on synthetic data

| Question | Evidence | Result |
|---|---|---|
| Do the pieces work together? | [`pilot-pipeline.json`](../rehearsals/2026-12-23-pilot-pipeline.json), `test/pilot-rehearsal.mjs` | 12 of 12 steps over 300 blocks: a rate limit, a timeout, two crashes, a redelivery, a dead letter, a 15-block reorg, two agreeing rebuilds, and a release that stops at finality |
| Is a bad history refused? | Same test | A missing block stops the run. A fork below finality stops it for quarantine and review |
| Is the lending arithmetic right? | `test/lending-pilot.mjs`, `scripts/oracle/lending_position_oracle.py` | A separate Python calculation agrees with the replay on the fixtures and on random positions |
| Can one source prove finality? | [`gateway-method-matrix.json`](gateway-method-matrix.json) | No. One gateway shows only that it agrees with itself |

The rehearsal found one defect, now fixed: after a reorg, the outbox refused the new branch for good and could still apply work queued for the old one.

## Four levels of proof, kept apart

| Level | State on 2026-12-25 | What it would take |
|---|---|---|
| Local, synthetic | Shown for the pieces in the table above, and for eMode, isolation mode, stable debt, rounding and the liquidation boundary of Aave V3.0 to V3.7, against the published contract source (`test/lending-aave-versions.mjs`) | The contract version and code of the real pool (#790) |
| Isolated live test | Not started. Sepolia access is approved, but there is no endpoint or credential | The owner creates both (#787) |
| Infrastructure ready | Not shown. Recovery, queues and storage ran on local D1, R2 and Queues only | An isolated Cloudflare environment and a measured restore (#80, #788, #789) |
| Network admitted | None. Ethereum is a candidate and 24 networks are blocked | D05 and D13 answered, then a signed decision |

A result at one level is never evidence for the next.

## Cost, one test network

These are counts from the local run, multiplied by written assumptions: one block every 12 seconds, a 30-day month, and forward ingestion only.

| Blocks per window | Gateway calls a month | D1 rows written | R2 writes | Queue operations |
|---:|---:|---:|---:|---:|
| 1 | 1,080,000 | 1,080,000 | 216,000 | 648,000 |
| 10 | 302,400 | 108,000 | 21,600 | 64,800 |
| 100 | 224,640 | 10,800 | 2,160 | 6,480 |

- Each Cloudflare meter in the table is below its monthly allowance on the paid plan, taken alone. The allowance is shared with the rest of the platform, whose use is not counted here.
- **The gateway price is unknown**, so every total is a lower bound.
- Windows of 10 blocks need 72% fewer gateway calls than single blocks, and add about two minutes before a window closes.
- Not counted: retries, reorg re-reads, index rows, storage, Durable Object time, logs and user reads.

## Claims this evidence does not support

- Uninterrupted availability, independent finality, or complete asset coverage.
- Any hosted latency, CPU, queue age, restore time, archive depth or gateway limit.
- Any result about a real Aave or Morpho position. No deployment is admitted (D13).
- Demand. No buyer study has run (#801, #830).

## To move from narrow to go

1. The owner sets the 15 Gateway gates (D05), with a reviewer, a review date and an expiry for each.
2. The owner creates the Sepolia endpoint and stores its credential as an environment secret.
3. The Sepolia column of the method matrix is measured, then the mainnet column.
4. A gateway price is recorded and the spending ceiling is revisited (D10).
5. Someone other than the author verifies the position, scenarios, exceptions and correction chain.
6. Each acceptance line gets one accountable reviewer, and #832 is signed.

**Stop if** the Gateway terms refuse the intended use, a finalized block changes hash, or two independent rebuilds disagree without an explanation.

**Reassess on** 2027-01-15, or when D05, D10 or D13 changes.
