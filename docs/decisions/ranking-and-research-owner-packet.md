# Owner decisions: rankings, public research and trust pages

Prepared 2026-12-25 for the designated owner by `DFS-20261225-S04B`. It covers decisions 1 to 11 of [the 25 December handoff](../handoffs/2026-12-25/public-research-registry-S04B.md#owner-decisions).

**Nothing here is decided.** A recommendation is engineering advice. It changes nothing until the owner records a decision on the issue named. Until then each feature stays off or its value is withheld.

## Decide first

Three decisions unblock the most work, in this order: **1** data providers, **6** thresholds (they need a measured trial run, which needs 1), and **11** evidence storage. The read limit in **4** is the quickest: one number.

## 1. Licensed data providers (#195, #114)

**Today:** all 10 providers are `under_review`. No provider of circulating supply is named at all. The two price providers share an upstream, so they count as one.

**Question:** which provider may be used for price, and which for circulating supply? For each, may values be shown on a page, exported, and served by the API? May raw responses be stored?

| Option | Effect |
|---|---|
| A. Keep deferring | No real ranking. All other engineering continues |
| B. Choose a primary price provider, an independent second one, and a supply provider | A measured trial run can start |
| C. Choose for the page only | Pages could show values. A published ranking still needs the API right |

**Recommendation:** B. Someone who can open the providers' sites must first read and date their terms; section 2 of [source-licences.md](../data-contracts/source-licences.md) has the list, and none has been read.

**To record:** for each provider, a row in `source-licences.json` with `state`, `redistribution`, `effective`, `attribution`, `upstreams` and `decision_ref`. To refuse a provider, use `state: rejected` (#1657).

## 2. Switching on public research links (#136)

**Today:** `research_entry: false`. The pages exist but are not linked, and they show demo data.

**Question:** link them now, clearly labelled as a demo, or wait for real data?

**Recommendation:** wait for the first approved ranking, so the first public visit does not lead to demo figures. Both states are tested, so the switch is one line in `_config.yml`.

## 3 and 4. Public wording and access limits (#153, #157, #158, #166)

- **Wording:** approve, or edit, the inclusion policy, the corrections policy, the ranking rules and section 9 of the API page.
- **Read limit:** how many public API requests per minute may one address make? The limiter is built but not connected, because no number is approved, so `/api/v1` reads have no limit of their own today. Other public reads allow 20 to 60 a minute. **Recommendation:** connect it at 120 a minute, the example in the code, and review it after a month of measured traffic. Please decide this one early.

## 5. Real-world assets (#171)

Separate rankings are already decided (23 December). Three points are open:

1. **Where "represented" ends.** The external framework does not define it. **Recommendation:** treat an asset as represented when the token is not the legal record of ownership, and send unclear cases to a steward.
2. **Which net asset value, per issuer.** Transaction value and mark-to-market value mean different things. **Recommendation:** the value at which the issuer actually redeems, recorded per issuer with its evidence.
3. **How old that value may be.** No number is proposed: it needs measured publication intervals per issuer.

## 6. Ranking thresholds (#161, #169, #170, #172)

**Today:** every threshold is unset, so publication is refused. No number is proposed here, because none has been measured.

| Needed | Set after |
|---|---|
| Allowed difference between price providers, and between supply figures | the trial run |
| Age limits for price and supply (working values exist, unapproved) | the trial run |
| Publication: minimum coverage, maximum withheld share, unexplained rank changes | the trial run |
| Growth from 25 to 50 to 100: six limits | seven daily rankings at the smaller size |
| Collectibles: how old a floor price may be, and whether tokens in escrow or staking count | the trial run; the second is a policy choice |

**Question now:** may a trial run read the chosen providers and store the results, without publishing? It needs decision 1.

`node scripts/ranking-readiness.mjs --size 25` (#1657) lists what is still missing at any time.

## 7. Trust center (#820, #741)

**Today:** `/trust/` is built, is not linked from the footer, and is hidden from search. A part with no health evidence shows as "Unknown".

**Question:** is the text approved, may the footer link to it, and what is the permanent address of the public changelog?

**Recommendation:** approve and link it only once at least one health feed reports, so that the page does not open with every part "Unknown".

## 8. Unstable rankings (#828)

**Question:** when a defensible change in how supply is defined reverses the order of two assets, does the ranking withhold them, publish with a warning, or fix one definition?

**Recommendation:** publish under the one stated definition, with a warning on the affected rows. Today the test harness withholds and waits for this decision.

## 9 and 10. Admin access (#117, #158)

- **When do admin pages move from the single admin flag to roles?** **Recommendation:** after at least two people hold each needed role in production, so nobody is locked out.
- **For how long is a repeated sign-in valid for a sensitive action?** It is unset, and enforced actions refuse until it is set. It should come from how long those actions really take.

## 11. Evidence storage (#165, #80)

**Today:** no storage bucket is configured. The ranking builder refuses to publish without an immutable copy.

**Question:** may a private bucket be created and bound as `EVIDENCE_BUCKET`, and how long are copies kept?

**Recommendation:** yes, private, with no automatic deletion of published rankings.

## Switches that stay off until the owner releases them

| Switch | Turns on | Also needs |
|---|---|---|
| `research_entry` | Links to public research | 2, 3 |
| `RANK_SNAPSHOT_JOB_ENABLED` | The ranking builder | 1, 6, 11, a declared cohort and a schedule line |
| `pro_reports`, `pro_shell` | Reports and the new layout | their own release decisions |
| `portfolios_page`, `stress_lab` | Portfolios and stress tests | their Worker switches and migrations |

Two approvals can never be given in advance: an independent person's recalculation, and the owner's go for that exact ranking.
