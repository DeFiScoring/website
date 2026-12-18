# Cloudflare qualification: S12 verification and gap-fill (2026-12-18)

Session DFS-20261218-S12. Claim: DeFiScoring/website#200, comment 7824490154.
Issues: #785, #786, #787, #788, #789, #790, #791, #792, #795, #796 (pilot #712). #793 was added for its cost-category findings only: claim extension 7826247857.

**Fixture-only.** No node, RPC, Gateway call, paid service, binding, route, migration or secret was used or changed. Nothing here admits a source to production, grants usage rights, or approves spending or a release.

## Revisions

| Input | Revision |
|---|---|
| `main` | `a0141620` |
| S13's #884 (C1–C5, C7, C9) | `45642aa4` |
| S14's #955 (C6, C8, C10–C12, activation packet) | `0efd8571` |
| This branch, stacked on #884 | `claude/upbeat-mendel-ydw2i4` |

Every result below was run on this branch merged with `main` and #955, which needed two mechanical conflict resolutions in `test/manifest.json` and `test/run.mjs`.

## Gap-fills in this branch

| Finding (source) | Before | After | Test |
|---|---|---|---|
| CodeQL high, `network-admission.js:153` (#884 CI) | `esc()` escaped `\|` but not `\`, so an input `\|` could produce an unescaped pipe | Backslashes are escaped first, and CR/LF collapse to a space. The generated view is byte-identical (`network-admission-view.mjs --check`). | `qualification-gaps`: 5 checks, including a hostile-input sweep |
| #788: a gap is not reported as a range (S14, task 8) | A gap showed only as a held watermark | `missingRanges()` / `gaps()` list missing `{from, to, blocks}`, for windows fetched and windows with a manifest, with the held watermarks and an `alert` flag | 11 checks. A crash after the object write shows in `manifest` only. |
| #788: a conflicting duplicate is silent (S14, task 8) | Same range with another hash: written to R2, then dropped with no error | Refused as `conflicting_duplicate`, or `overlapping_window` for a partial overlap, before any R2, D1 or queue write. Recorded in `d1.fork_signals` with both hashes and routed to `classifyFork`. An exact redelivery is still idempotent. | 10 checks + 4 for the fork-classification hand-off (shallow reorg vs finalized conflict) |
| #789: affected projections are not identified (S14) | `rebuild()` named only the replaced block numbers | `affected_projections`: changed balances (before and after), retracted alerts and newly raised alerts | 9 checks |
| #793: no category roll-up (S14, task 16) | `projection()` gave per-meter lines and totals only | `COST_CATEGORIES` maps all 21 meters to storage, replay, api, report or ingest_shared (the same as #955's packet proposal). `platform` holds the base fee. Categories appear per month, per year and in total, and `reconcile()` checks that they sum to gross. An unpriced meter marks only its own category as a lower bound. | `qualification-gaps`: 18 checks, including the comparison with the packet |
| #793: replay has no cost line (S14, task 16) | Replay was mixed into forward `batch_compute_s` and `rpc_calls` | `replay_usage` per profile. A shared meter is costed once on the combined usage, so its allowance counts once, and the replay share goes to `replay`. New `replay_1000_blocks` unit vector, proposed and not measured until D09. Existing profiles are unchanged. | same suite |
| test-manifest (#884 CI) | #884's 7 suites were unclassified | 8 runner entries (the 7 plus `qualification-gaps`) with the `network-guard` prerequisite | `test-manifest` 25/25 on the merge |

**Mutation controls.** Each of these mutations made `qualification-gaps` fail:
- hash comparison disabled;
- overlap check disabled;
- gap emission disabled;
- balance diff forced;
- alert diff disabled;
- backslash escape removed;
- replay share zeroed;
- allowance applied to forward usage only;
- replay cost counted twice;
- unknown meters over-marked;
- base fee dropped from `platform`.

**S14's independent probes** (`scripts/verification/qualification-probes.mjs`) on the merge with `main` `6e55342e` and #955: 26 pass and 0 findings, down from 21 pass and 5 findings.

## Acceptance criteria → evidence

Key: **met (fixture)** means a test demonstrates the criterion on synthetic or recorded fixtures. **Owner** means it needs a decision, signature or live access that no session can supply.

| Issue | Criterion | Status | Evidence |
|---|---|---|---|
| #785 | 25 distinct decisions; Ethereum candidate-only; others blocked | met (fixture) | `network-admission` 48/48 |
| #785 | RAM, disk, peer transport, resync and operator figures per node family, from dated vendor links | **Owner (D04)** | Fields are `null`/unverified by test; no figure is taken from memory |
| #785 | Unrecognized chain, obsolete signed revision and bridge deposit never go live | met (fixture) | `network-admission` |
| #785 | Requested source, effective source and reason on every decision; #258 default unchanged | met (fixture) | `network-admission`. Adopting the strict mode is **owner (D02)**. |
| #785 | Reviewer signature per decision | **Owner (D03)** | packet on #955 |
| #786 | Silence is never approval or zero cost | met (fixture) | `gateway-eligibility` 43/43 |
| #786 | Five distinct uses with no inheritance | met (fixture) | `gateway-eligibility` |
| #786 | Reviewer and expiry per gate; test access separate from release; a lapse is restrictive | met (fixture) | Real gate values are **owner (private worksheet)**. Eligibility, permitted uses and costs stay **unverified**. |
| #787 | Lookback, incident-window and log-split boundaries | met (fixture) | `strict-gateway` 57/57 |
| #787 | Failure classes; bounded backoff; no alternate provider | met (fixture) | `strict-gateway` refuses client-supplied fallbacks and alternates. A wrong network answers `wrong_network` and is not retried. |
| #787 | Hash pinning; a same-gateway proof is not independent consensus | met (fixture) | `strict-gateway`. Conflict A9 (`eth_getProof` in the method set vs the allowlist) is **owner (D08)**. |
| #787 | Method matrix: fixture, test and mainnet columns | fixture column met | Test and mainnet columns stay **unverified** until an approved live run |
| #788 | Crash matrix with one logical effect | met (fixture) | `ingest-outbox` 42/42 |
| #788 | Contiguous watermarks; nothing advances past a gap | met (fixture) | `ingest-outbox`, plus the `qualification-gaps` ranges and conflict refusal |
| #788 | Batch of 10, 5 retries, DLQ with receipts, metrics | met (fixture) | Live latency, queue age and CPU need **owner (D09, isolated environment)** |
| #788 | Simulated and published data isolated | met (fixture) | `ingest-outbox` |
| #789 | Reorg, finalized conflict, unknown ancestor and stall; quarantine with independent review | met (fixture) | `fork-recovery` 33/33 |
| #789 | Late jobs and a halfway resume give the same result | met (fixture) | `fork-recovery` |
| #789 | Partial ranges unpublished; shard receipts and epoch; old and new hashes, descendants | met (fixture) | `fork-recovery`, plus `affected_projections` |
| #789 | Freshness, replay duration and calls per block; head-pressure suspend; no-go | met (fixture) | Real durations need **D09** |
| #790 | Immutable manifest; second run with no source calls | met (fixture) | `lending-pilot` (#955) |
| #790 | Reconciliation; rounding explained; residual fails | met (fixture) | `lending-pilot` |
| #790 | Six rejection classes with reason codes and suppression | met (fixture) | `lending-pilot` |
| #790 | Parameter-only governance change | met (fixture) | `lending-pilot`. Not covered (S14 exclusions): eMode, isolation, stable debt, 3.1+ rounding, liquidation eligibility. |
| #791 | 12,500 / 8,000 / 80% table, shocks, below/at/above at 1.00 | met (fixture) | `position-math` 33/33 |
| #791 | Explicit outcomes for degenerate inputs | met (fixture) | `position-math` |
| #791 | Independent reference; persisted revision | met (fixture) | `position-math`. Wiring into the personal report is not done; it needs an admitted source. |
| #793 | Storage, replay, API and report costs separated; replay has its own line (task 16) | met (fixture) | `qualification-gaps` (#793 block), `cost-model` 35/35. Prices for DO, Queues, R2 operations and RPC stay undated, so those category totals remain lower bounds. Real prices need the **owner's price sheet**. |
| #792 | Coverage, misses, false alerts, lead times, frozen denominators | met (fixture) | `lending-pilot` |
| #792 | Five timestamps; stale feed opens an interruption | met (fixture) | `lending-pilot` |
| #792 | Cost per affected position at equal scope; no duplicate incident | met (fixture) | `lending-pilot` |
| #792 | Synthetic, historical and unavailable kept separate; no prevention claim | met (fixture) | The historical slot is `unavailable` until there is recorded data under an approved right |
| #795 | Accrual, repay and partial withdrawal; smallest-unit rounding; zero shares | met (fixture) | `lending-pilot` |
| #795 | Vault and direct overlap without doubling NAV; caps vs allocations | met (fixture) | `lending-pilot` |
| #795 | Unknown market or missing quote withheld; per-market admission | met (fixture) | Production admission per market is **owner (D13)** |
| #796 | Shared funding across spokes; loss booked once and attributed | met (fixture) | `lending-pilot` |
| #796 | Hook revision invalidates; missing semantics withheld | met (fixture) | `lending-pilot` |
| #796 | Per-deployment admission and rollback | met (fixture) | `lending-pilot`. No deployment is admitted. |

## Source-policy and infrastructure record

- **Runtime:** Cloudflare only (Workers, Durable Objects, D1, R2, Queues). Every module above runs on injected in-memory stores. No external RPC, tunnel or public fallback endpoint exists in code: the strict reader refuses client-supplied destinations, fallbacks and alternates.
- **Ethereum Gateway eligibility, permitted uses, SLA and cost:** **unverified.** There is no dated vendor evidence and no approved test access.
- **Recorded-data usage rights:** **unverified** for every use. The C8 and C10 historical slots therefore stay `unavailable`.
- **Node hosting for the other 24 networks:** blocked. Cloudflare-native node hosting is not supported, and no separately approved native source exists.

## Activation blockers (none can be cleared by a session)

1. **D02:** adopt the strict policy as an opt-in mode.
2. **D03:** reviewer and date on each of the 25 decisions.
3. **D04:** node-family figures from dated vendor links.
4. **Private Gateway worksheet:** eligibility, uses, SLA, quote (#786).
5. **D08:** resolve `eth_getProof`, method set vs allowlist (#785/#787).
6. **D09:** isolated environment for metered latency, queue, CPU and restore measurements (#788/#789).
7. **D13:** per-market and per-deployment admission records (#790, #795, #796).
8. **Approved live test, then mainnet, runs:** these fill the method-matrix columns. They are not to be activated by sessions.
9. **Dependencies still open:** #747, #175, #179 (#790); #756, #196 (#788).

## Integration

#884 is a draft whose head has not moved since 2026-12-16. This branch is stacked on it so the diff shows only these changes. S13, or any later owner of #884, can merge `claude/upbeat-mendel-ydw2i4` into #884 to clear both CI failures. When #884 and #955 both land, `test/manifest.json` and `test/run.mjs` need the mechanical union described above.

**Changelog duplicate.** Before this branch, #884 and #955 each added a `_changelog/712-*` note, and `test/changelog.mjs` failed with duplicate-id whenever both were present. This branch renames #884's note to its PR number, `884-cloudflare-qualification-fixtures.md`, with the heading `(#884, #712)`. The checker passes with #955's `712-lending-pilot-fixtures.md` beside it. If #884 lands without this branch, the duplicate comes back.
