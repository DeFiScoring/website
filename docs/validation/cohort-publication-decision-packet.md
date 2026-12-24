# Decision packet: publishing the first ranked cohorts

Issues: #169, #170, #161, #164, #171, #172, #828, #195, #114. Prepared 2026-12-23.

**Status: publication is refused.** The gate in `worker/lib/publication-gate.js` refuses for the reasons below. This packet lists the decisions that would change that. It proposes no threshold, claims no live coverage and records no approval. All test evidence is synthetic.

## What the gate says today

| Gate | State | Who can change it |
|---|---|---|
| Source policy thresholds | `price.tolerance_bps` and `supply.divergence_bps` are unset, so assembly stops with `policy-not-calibrated` before anything is ranked | Owner, after a measured baseline (#161) |
| Source rights | No row of `docs/data-contracts/source-licences.json` is `active`. Every upstream is `under_review` with redistribution `none` | Owner (#195) |
| Numeric gates | `entity_coverage`, `withheld_rate` and `unexplained_rank_changes` are unset | Owner, from the #169 baseline |
| Independent reconstruction | Not performed. The automated oracle in `test/cohort-reconstruction.mjs` does not count | A person who did not build the snapshot |
| Owner approval | Not recorded | Designated owner |

## Decisions, in the order they unblock each other

1. **Data source and rights (#114, #195).** Which price source and which circulating-supply source may be stored, shown on a page and served by the API? Record each as an `active` licence row with `decision_ref`, `effective` and `redistribution: api`.
   - Today's owner decision (15 Dec 2026) is to defer and publish only permitted fields.
   - The register lists no source for circulating supply at all: `circulating_supply` maps to an empty list.
   - The two price sources in the register share upstreams, so they do not count as two independent sources.
2. **Baseline run (#169).** May a shadow run read the chosen sources and store observations, without publishing? It needs decision 1 for storage and a measured cost (#114). Its output is the input to decisions 3 and 4.
3. **Source policy thresholds (#161).** `tolerance_bps` and `divergence_bps`, as a new policy version. Also approve the freshness budgets for `price_observation` and `supply_observation`, which are provisional (#146), and `max_observation_age_s`.
4. **Numeric gates (#169, #170).** Three publication thresholds: `entity_coverage`, `withheld_rate`, `unexplained_rank_changes`. Six expansion thresholds: `freshness_p95_s`, `withheld_rate`, `unexplained_rank_changes`, `d1_rows_read`, `d1_rows_written`, `subrequests`.
   - Is a capitalization-weighted figure required before publication? It needs a licensed reference total. Without one it stays `not-available`, and the gate does not ask for it.
5. **Multi-chain supply (#164).** The rules withhold an asset when any chain's supply is missing or the escrow is not recorded. Is that the wanted result for the first cohort, given that large assets are often on several chains? The alternative, ranking on a source's whole-asset figure, would need a new rules version. If the rule stays, escrow balances need a table and a reader.
6. **Correction policy (#158, #165).** The assembler withholds an asset only while a steward has marked its correction `disputed`. Confirm, or say which other states withhold.
7. **Real-world assets in the general ranking (#161, #171).** The source policy prices an `rwa` token by issuer NAV first, while #171 gives those tokens cohorts of their own. Do they also appear in the general `fungible` ranking, on that basis? The snapshot records `price_basis`, so either answer can be applied. For #171 itself, three points stay open: the boundary of "represented", the NAV series per issuer and the NAV age budget.
8. **NFT cohort (#172).** The floor age budget, and confirmation that tokens in escrow, staking or bridge contracts count as eligible supply.
9. **Unstable order (#828).** When a defensible change of supply definition reverses ranks, does the index abstain, publish with a warning, or fix one definition? Today the harness abstains and marks the decision `blocked_for_owner`.
10. **Tie rule (#165).** Two rules are in the repository, and #165 asks for one recorded decision.
   - Snapshots give distinct ranks: equal caps are ordered by subject id, ascending (`TIE_POLICY` in `worker/lib/rank-snapshot.js`, stated in every header).
   - `methodology.md` section 7.1 says equal caps share a rank and the next is skipped (1, 2, 2, 4). The #828 harness does the same.
   - The page and the snapshots must agree before the first publication. #165 asks for one total order, which the snapshot rule gives. If it is kept, section 7.1 has to change.
11. **Reviewer (#169).** Who performs the independent reconstruction, by role, and where is the record kept?
12. **Go or no-go (#169).** For one `content_hash`, after decisions 1 to 11 and the reviewer's record.

## Evidence available now

| Claim | Evidence |
|---|---|
| First 25 and first 100 are rebuilt by an oracle that shares no kernel code | `test/cohort-reconstruction.mjs` |
| Twelve published days, with restatements, are replayed day by day against a second outside calculation, and every public read of the past returns what was public then | `test/rank-history-replay.mjs` |
| Stale, missing, contradictory, restated, duplicated and future-dated observations each give the declared result | same, one asset per defect, each larger than every ordinary asset |
| A published snapshot replays to the same hash after later corrections, delistings and merges; the corrected view is a separate revision | same |
| Each missing or wrong record refuses publication on its own | same, 21 single-fault cases |
| A second oracle on a different universe agrees | `test/cohort-replay-oracle.mjs` |

None of this says how many real assets would rank, what coverage would be, or whether a source is accurate. Those need decision 2.

## Reviewer's procedure

1. Take the snapshot's `snapshot_at`, `published_at` and `content_hash`.
2. From the stored observations, not from the Worker's code, recompute each cap as price × supply ÷ 10^decimals, rounded half to even at 6 places. Subtract the amounted `netted` legs from the supply first.
3. Order by cap, largest first. Break ties as the snapshot header's `tie_policy` states (today: subject id, ascending; see decision 10).
4. Compute the rank digest as described in [the contract](../data-contracts/cohort-assembly.md#the-gate) and compare it with the gate's.
5. Record the role, date, digest, evidence reference and every step that needed help.
