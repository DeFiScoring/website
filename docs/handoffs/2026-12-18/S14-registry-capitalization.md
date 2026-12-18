# DFS-20261218-S14: asset directory and multi-asset capitalization

**Base:** `main` @ `a0141620`. **Branch:** `claude/friendly-allen-80bmfv`. **PR:** #983 (draft).

The mission covered ten candidate issues. Most of the work had already landed, or was held by other sessions' open PRs. This session claimed only the part that no one held. The rest it verified on the branch, with 0058 applied, and recorded below.

## 1. Claims and eligibility

| Issue | State found | Eligible? | Action |
|---|---|---|---|
| #149 identifiers | Code on main (`ids.js`, 45/45). The only open box is the two approvals; the owner decided on 15 Dec that #705 meets it. | No, owner only | Verified |
| #150 registry schema | On main (`0018`, 69/69). Query-plan checks of the library's own statements are in #881 (S07). | No, held by #881 | Verified |
| #151 classes and facets | On main (38/38). Methodology anchor and policy page are in #928. | No, held by #928 | Verified; classes recorded in §4 |
| #152 lifecycle and as-of | On main (61/61, repoint 17/17). As-published checks are in #881. | No, held by #881 | Verified |
| #153 inclusion and queue | On main (70/70). Published policy pages are in #928. | No, held by #928 | Verified |
| **#154 crosswalk** | Diff and write side on main. **Findings storage, coverage summary and the scheduled job were open** (S07 handoff, row 6), and no PR held them. | **Yes**, storage and summary | **Claimed** ([comment](https://github.com/DeFiScoring/website/issues/154#issuecomment-7824546258)); implemented in #983 |
| #160 observations | On main (99/99). Retention periods wait on #114 (owner, licensing). | No, owner decision | Verified |
| #163 cap math | Every acceptance item met (60/60), S03 on 17 Dec. | No, done | Verified |
| #164 double counting | Per-leg amounts in #904; rules 1.1.0 in #878. | No, held by #904 and #878 | Verified |
| #165 rank snapshots | Every acceptance item met (134/134), 16 Dec. The scheduled builder waits on #109 and #161. | No, done or blocked | Verified |

**Migration slot:** `0058`. My #200 request ([comment](https://github.com/DeFiScoring/website/issues/200#issuecomment-7824548349)) named `0056`, but S07 had claimed it five minutes earlier (#973, now on main) and S10 asked for `0057` first, so under the first-request rule it moved to `0058` (S07 slot note, [comment](https://github.com/DeFiScoring/website/issues/200#issuecomment-7826236168)). `0053` is on main, and #898 carries `0054` and `0055`. The SUITES line was requested in the same comment.

## 2. Delivered (#983)

- **`migrations/0058_crosswalk_findings.sql`:** additive. It creates `crosswalk_runs` (an append-only ledger) and `crosswalk_findings` (one open row per dedupe key, closed rows frozen, never deleted). Its CHECK refuses a non-complete run that clears anything.
- **`worker/lib/crosswalk-store.js`:** `recordRun`, `priorFor`, `closeFinding`, `openFindings` and `coverageSummary(asOf, knownAt)`.
- **Contract:** the section "Crosswalk findings, run ledger and coverage (#154)" in `docs/data-contracts/registry.md`.
- **Index and manifest:** `docs/contract-index.json` (migration `main` + sha256, two tables, the runner request) and `test/manifest.json` (deferred until S03 adds the line).
- **`test/crosswalk-store.mjs`:** 58/58, offline. Five mutations of the store are each caught.

These requirements from the brief are covered here:
- **Identifiers independent of symbols.** Findings key on contract or provider id. Duplicate tickers raise no conflict, and the ticker is carried for the steward but never compared.
- **Missing evidence.** A partial, failed or empty run clears nothing and changes no mapping. Coverage shows `last_run: null` rather than zero for a provider that has never run.
- **Time-bounded mappings.** Coverage follows the registry's bitemporal as-of rule: a closed mapping stops counting from its `valid_to`, and history keeps it.
- **Backwards compatibility.** The new library on a pre-0058 database answers `unavailable`. The old Worker never reads the new tables. The public API suites pass with 0058 applied (§3).

## 3. Verification (branch with 0058 applied, offline)

| Suite | Result | Issue |
|---|---|---|
| ids | 45/45 | #149 |
| registry | 69/69 | #150 |
| classification | 38/38 | #151 |
| registry-lifecycle, registry-repoint | 61/61, 17/17 | #152 |
| inclusion | 70/70 | #153 |
| reconcile, crosswalk-apply, **crosswalk-store** | 28/28, 29/29, **58/58** | #154 |
| observations | 99/99 | #160 |
| cap-math | 60/60 | #163 |
| supply-netting, supply-netting-overlap | 64/64, 29/29 | #164 |
| rank-snapshot | 134/134 | #165 |
| read-api-v1, read-api-v1-caps, v1-payloads, v1-dispatch | 66/66, 156/156, 125/125, 47/47 | API compatibility |
| api-legacy-shapes, registry-parity | 46/46, 38/38 | legacy API compatibility |
| migrations-order, migration-ledger, schema-readiness, derived-row-guards | 76/76, 59/59, 31/31, 13/13 | migrations |
| contract-index (also with `CONTRACT_INDEX_BASE=origin/main`) | 112/112 | #200, #82 |

**Full `npm test`, run before the index recorded the PR number:** 353/354 suites and 18,546/18,551 checks. The one failure was `contract-index registration-no-pr`, which the follow-up commit fixed. No live provider, RPC, D1 or billing call was made.

## 4. Unsupported asset classes

The vocabulary is `docs/data-contracts/classification.md` §2. It has six classes: `nft_collection`, `receipt`, `stablecoin`, `rwa`, `protocol_token` and `native_crypto`.

Anything else is not supported. Under inclusion policy 1.x (`docs/methodology/inclusion-policy.md`):
- a subject with no class becomes `class-unassigned`;
- a subject with a class outside the vocabulary becomes `class-unsupported`.

Both are `unranked`. The issues name these subjects, or they appear in provider listings, but they have no class of their own:

| Not supported as its own class | Where it falls today | Why |
|---|---|---|
| Liquid-staking and restaking tokens as a class | `receipt` with sub-label `staking_receipt`, only when a `receipt_of`/`wraps` edge exists. Otherwise `unclassified`. | No class-level evidence test beyond the edge. |
| LP / pool-share tokens | `receipt` + `lp` with an edge. Otherwise `unclassified`. | Pool composition is not modelled as supply legs (#164). |
| Leveraged, rebasing-index and structured products | `unclassified` (a rebasing receipt keeps `rebasing`). | No vocabulary entry. |
| Memecoins and tokens with no issuer evidence | `unclassified` | `protocol_token` needs an `issued_by` edge or protocol documentation. |
| Synthetic and derivative tokens (perp positions, options, synthetic assets) | `unclassified` | No vocabulary entry. |
| Pre-mint, vesting and locked allocations | Not a subject. They affect FDV only (separate FDV table, #160). | Circulating cap never counts a non-circulating supply definition (trigger, #160). |
| NFT items, as opposed to collections | Not a subject. Only `col_` collections exist. | #149 has no item-level kind. |
| Non-EVM chains beyond `eip155`, `bip122` and `solana` | `unsupported-chain-namespace` at parse | `ids.js` `CHAIN_NAMESPACES`. A new namespace is a minor version of the identifier contract (#149, #187). |

Adding a class follows the change procedure in `classification.md` §7, which is an owner decision. This session added none.

## 5. Source limitations

| Limitation | Effect | Where recorded |
|---|---|---|
| No attributable circulating-supply source is fetched (M1 field map: `circulating_supply` has no licence) | Caps from live sources are withheld. Snapshots are built from declared or fixture inputs only. | `source-licences.md` §4, #195 |
| Applicable terms are "not read" for every upstream (CoinGecko, DefiLlama coins and API, Alchemy, Moralis, Reservoir, Etherscan family, Snapshot hub) | No row can be `active` without an owner `decision_ref`. Publication of derived fields waits on the owner. | `source-licences.md` §2–3, #114, #195 |
| The price fallback (`coins.llama.fi`) is queried by the primary's own ids and shares an upstream | It is never independent corroboration. Agreement needs another independence group. | `source-licences.md`, `capitalization-sources.md`, #194 |
| `worker/lib/prices.js` caches bare spot numbers in KV for 60 s, with no source or time | Never an input to `cap_observations` | `capitalization.md` "What exists today" |
| The provider `mcap` pass-through in the protocol score | Not an input, fallback or cross-check for caps without #161 | `capitalization.md`, #160 |
| Retention periods for observation classes | Not set; they depend on feed licensing | #160, #114 |
| Reservoir service availability is unverified | Owner: confirm, or remove the tier | `source-licences.md` §3 |
| The crosswalk has no live provider listings: no fetch job and no cron | `recordRun` is exercised only with fixtures. Coverage reflects mappings, not fresh listings. | #983, #109, S03 cron |
| `reconcile()` per-listing coverage assigns a multichain item to its first listed chain | Kept only as reported (`coverage_json`). The registry-reconciled summary does not use it. | `registry.md` #154 section |

## 6. Unresolved dependencies

1. **S03 (#200):**
   - confirm slot `0058`, or allocate another (only the file name and index row change);
   - apply the `crosswalk-store` SUITES line, then move the manifest lane from `deferred` to `runner`;
   - a cron entry for the scheduled reconcile job.
2. **#109:** job-run ids for `run_id` / `recorded_by`.
3. **#157:** HTTP exposure of `coverageSummary` and the open findings queue.
4. **#159 and #204:** move the in-code chain vocabulary and representation hints onto mappings and typed relationships.
5. **Owner decisions:**
   - #149 approval record;
   - #160 and #114 retention periods;
   - #195 licence decisions, which gate any live cap publication;
   - #164 and #165, which wait on #904 and #878 merging.
6. **Other sessions' PRs that must merge to close their issues:** #881 (#150, #152), #928 (#151, #153), #904 and #878 (#164).
