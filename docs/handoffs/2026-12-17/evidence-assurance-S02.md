# DFS-20261218-S02: evidence, validation and assurance (#745, #747–#750, #772, #773, #824, #826, #828)

**Base:** `main` @ `a0141620`. **Claim:** [#200 comment 7824348464](https://github.com/DeFiScoring/website/issues/200#issuecomment-7824348464).
**Branches:**
- `claude/beautiful-bell-6ljzmb`: the oracle suite, six module fixes and the probe fix.
- `claude/beautiful-bell-6ljzmb-745`: carries PR #895 forward.
- `claude/beautiful-bell-6ljzmb-748`: carries PR #899 forward.

**Inputs:** synthetic fixtures only. Every suite ran under `DEFI_NET_GUARD=enforce`. No RPC, no provider and no production data. Nothing was deployed and no setting was changed.

This record grants no production access, spending, outreach or release approval. It records **no** reviewer judgment, signature, model promotion, legal permission or empirical validation result. Every such item below is listed as open.

## Method

1. Each issue's suites were re-run at `a0141620`.
2. Each figure an issue states was recomputed in `test/evidence-oracles.mjs`. The suite uses its own exact BigInt rational arithmetic and never the module's decimal library, so a shared defect cannot pass both.
3. Each module got adversarial inputs: missing values, the wrong sign or unit, coercible strings, reordered reports, unknown provenance and inherited property names. The question each time was whether a figure, a rank or an independence claim could come out of evidence that is missing or malformed.
4. Every fix has a check that fails on the code before the fix (mutation evidence below).

## Results by issue

| Issue | Found at `a0141620` | Change | Evidence |
|---|---|---|---|
| #745 | On PR #895 only, with 2 open review findings | Carried forward (S10 commits unchanged) onto current main. Fixes: (1) a non-array `subjects` or `grants` threw instead of denying; (2) `FIELD_POLICY` was mutable, so a consumer could add `email_hash` or set retention to 99,999 days; (3) `__proto__` and `constructor` as purposes returned `purpose_disabled_pending_review`, which implies the purpose exists; (4) the audit record stored inherited names; (5) `permittedFields(…, "constructor")` threw | `purpose-policy` 89/89 (was 62). The original module fails 10 new checks, then crashes |
| #747 | On main; 39/39 | `reconcileLedger` could be plugged. A rounding of `5`, a negative fee, a misspelt or missing direction (counted as an outflow) and a reused receipt each made a broken ledger reconcile. A non-decimal fee threw | `evidence-oracles` #747 (8 checks); `economic-admission` 39/39 |
| #748 | On PR #899 only. The residual patch on main had been unapplied since 12-16. 3 open review findings | Carried forward with the residual patch applied. Fixes: (1) `eligible_for_review` exposed a probability before the review; it now carries counts only, with `probability_withheld`; (2) reviewer finals were not reconciled with ledger outcomes; a mismatch is now `adjudication_not_reconciled`, listed by row; (3) observed + unresolved evidence was labelled `observed_evidence_only` | `outcome-cohort` 52/52 (was 40). Residual T3–T5 change from NOT RUN to pass |
| #749 | On main; 39/39 | None needed. 150 seeded facilities never allocated above capacity or above a request, and filled in full when they fit | `evidence-oracles` #749 |
| #750 | On main; 45/45 | `healthFactor` returned `observed` for debt −5 (HF −20000), for negative collateral, and for threshold `80` (HF 113.6364). These are now withheld with a reason. Rounding is half to even at 4 places, confirmed on 200 seeded values | `evidence-oracles` #750 (10 checks) |
| #772 | On main; 38/38. **Residual probe T6 failed 3/4 on main** | The probe predated the required `calibration_rule`. Its first check passed for the wrong reason, so the probe was fixed (test only). Separately, `robustRanking([null,null],[15,25])` returned a robust ranking, which treated missing values as 0. A tie was reported as `order_flips` | `residual-validation` 121/121; `evidence-oracles` #772 (11 checks) |
| #773 | On main; 21/21 | `independentCorroboration` counted an empty or missing upstream list as independent. Case and whitespace variants of one source also counted as independent. Unknown provenance is now `upstream_unknown` | `evidence-oracles` #773 (5 checks); `risk-alert-bias` 21/21 |
| #824 | On main; 24/24 | None. Verify only. The residual probe T19 passes | `risk-rating-stability` 24/24 |
| #826 | On main; 15/15 | `overlapOnce` depended on the order of the reports when one position appeared twice with different amounts. It concatenated string amounts (`"0400300"`) and accepted negative or missing amounts. A dependency is now `quantified`, or `unresolved` with `amount: null` | `evidence-oracles` #826 (5 checks); `risk-as-known-replay` 15/15 |
| #828 | On main; 14/14 | A NaN supply was ranked **first** with `cap: null`. A negative supply or a numeric string was ranked too. Float noise split a true tie (3×0.1 against 1×0.3). These are now `supply_invalid` / `price_invalid`, and caps are compared at 15 significant digits | `evidence-oracles` #828 (6 checks); `risk-rank-stability` 14/14 |

### Stated figures recomputed independently (all agree)

- #750: HF 1.1364 at a debt of 88,000 and 1.2500 at 80,000. 200 seeded values agree.
- #772: loss 27/200 = 13.5%, exit 47/200 = 23.5%, survival 63/100 = 63%, summing to exactly 1. A=[10,20] against B=[15,25] is robust; A=[10,30] against B=[15,20] flips.
- #749: two claims of 80 on a capacity of 100 receive 100 in total.
- #747: 1000 + 100 − 5 − 0.004 = 1094.996.
- #826: the overlap is 700, not 1,100.
- #828: competition ranking gives 1, 1, 1, 4.

### Mutation evidence

- `evidence-oracles` against the modules at `a0141620`: **21/50**. All 28 adversarial checks fail, and the #826 oracle fails on the new `status` field. The 21 figure checks pass, so the stated arithmetic was already right; the defects were in what the modules accepted.
- `purpose-policy` against PR #895 head `312dcdcb`: 10 failures, then a crash on `permittedFields`.
- `outcome-cohort` against #899 with only the residual patch applied: the probability check fails, then the suite crashes on the missing `unreconciled` field.

## Dependencies and coordination

- **#895 and #899 belong to S10** (`session_014eo2…`), and no one has touched them since 2026-12-16 00:22. I did not push to S10's branches. The carry-forward branches keep S10's commits unchanged and add commits on top. **Merge the carry-forward PR or the original, not both.** The CI failures on the originals came from their old base's `claims` row (`probability of default` in two dashboard files), not from their code.
- **S03 (runner):** SUITES lines are requested for `evidence-oracles`, `purpose-policy`, `outcome-cohort`, `economic-admission`, `lookthrough-graph`, `correction-cases`, `history-selectors` and `residual-validation`. Each is deferred in `test/manifest.json`. I did not touch `test/run.mjs`.
- **#745 wiring** waits on #239 (role model) and #156 (subject binding). The policy is still not called by any handler.

## Open: owner or independent reviewer only (not done, not simulated)

- **#745:** the jurisdiction and product decisions for #544 and #545; a qualified review before any high-consequence purpose.
- **#747:** a permitted Cloudflare-only evidence source to qualify a real Aave V3 deployment. The no-go and retest trigger in the contract stand.
- **#748:** two qualified blind reviewers. Until then, adjudication is `pending`. No empirical benchmark is complete.
- **#749:** two independent reviewer mappings of the synthetic graph.
- **#750:** the reviewer study with real reviewers. Fixture responses are not reviewer evidence.
- **#772:** the signed retain, reject or collect-more-evidence decision (`blocked_for_owner`); fitting challengers on observed episodes; the tail-dependence challenger.
- **#773:** approval for any study of real alert history.
- **#824:** the independent accept, revise or withhold decision; sweeps on a rated cohort.
- **#826:** licensed source material for the real Curve and reserve-news timelines; a human reviewer recreating each dated decision.
- **#828:** the methodology decision where order is unstable; any financial index publication.

**No issue should be closed yet.** Each has open owner or reviewer criteria, and #745 and #748 also need a merged implementation.
