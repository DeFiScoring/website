# RWA size cohorts: definitions and sources

Status: **decided, rules 2.0.0** (#171), with the as-of rule added in 2.1.0 and the refusals in 2.2.0 ([cohort-transforms.md](cohort-transforms.md)). The project owner chose to follow RWA.xyz's structure. Transform: `worker/lib/cohort-transforms.js` (`COHORT_TRANSFORMS_VERSION` 2.2.0).

#171 asked for working definitions to be written only after the referenced distributed/represented framework had been read. That framework is RWA.xyz's. This note quotes it from primary sources, retrieved 11 December 2026, states the rules the transform follows, and lists what remains open. Nothing here is measured data, and no budget or threshold value is set.

## 1. What the framework says

**Who publishes it.** RWA.xyz. Announced 21 November 2025 ([announcement](https://app.rwa.xyz/blog/a-new-framework-for-tokenized-assets-distributed-and-represented)). The [Tokenization Type](https://docs.rwa.xyz/frameworks/tokenization-type) page carries no last-updated date.

**The two types:**

- **Distributed:** "Tokenized assets that can be moved to wallets outside the issuing platform and transferred between wallets, including those with whitelist or eligibility controls." ([Tokenization Type](https://docs.rwa.xyz/frameworks/tokenization-type))
- **Represented:** "Represented Assets are tokenized assets that cannot be moved to wallets outside the issuing platform or transferred between wallets." ([announcement](https://app.rwa.xyz/blog/a-new-framework-for-tokenized-assets-distributed-and-represented))

So distributed and represented classify an asset by **transferability**. They are not two valuation methods.

**How value is measured.** Both headline figures sum one metric, `bridged_token_value_dollar`. Its definition is "Bridged token supply multiplied by NAV, except for Broadridge DLR", where `total_issued_funds` is used instead ([metrics](https://docs.rwa.xyz/methodology/metrics#bridged-token-value), [homepage queries](https://docs.rwa.xyz/api/homepage-queries), [market cap and total value](https://docs.rwa.xyz/methodology/market-cap-and-total-value)). In the homepage filters, distributed is type 3 and represented is type 2.

**NAV:**

- "All NAV data is issuer-reported" ([NAV & Yield](https://docs.rwa.xyz/methodology/nav-and-yield)).
- When NAV is missing: "NAV is forward-projected from the last known value until a fresh report is received". The same page also says "We never interpolate, extrapolate, or estimate missing values." ([Data Quality](https://docs.rwa.xyz/methodology/data-quality))
- No maximum stale-NAV age was found, and no rule for aligning NAV with supply.

**Double counting:**

- RWA figures "exclude both stablecoins (`28`) and cryptocurrency (`26`)" ([homepage queries](https://docs.rwa.xyz/api/homepage-queries)).
- For bridges, balances in bridge lock addresses are subtracted from circulating supply ([Bridged Token Supply](https://app.rwa.xyz/catalog/metrics/bridged_token_supply_token)).
- No general rule was found for wrappers, fund-of-fund holdings, or reserves already counted elsewhere.

**Issuer NAV practice, examples only.** These show that a NAV's valuation time is issuer-specific and that a single issuer can publish more than one NAV series:

- **BlackRock DOLXX:**
  - JPMorgan Chase Bank, N.A. calculates the NAV per share ([prospectus/SAI](https://www.sec.gov/Archives/edgar/data/97098/000119312526327215/d45978d485bpos.htm)).
  - The transaction NAV is normally struck "as of 5:00 p.m. (Eastern Time)" on business days.
  - A separate daily mark-to-market series reflects the preceding business day.
- **Superstate / Invesco USTB:**
  - "NAV Fund Services" is the NAV calculation agent.
  - Chainlink posts the NAV per share on-chain once per day.
  - A continuous transaction price is extrapolated linearly from prior Market Day valuations ([Superstate docs](https://docs.superstate.com/investors/tokenized-funds/nav-income-and-yield), [Invesco](https://www.invesco.com/us/en/institutional/strategies/money-market-and-liquidity/ustb.html)).

## 2. Rules 2.0.0

| Topic | RWA.xyz | Transform 2.0.0 |
|---|---|---|
| Cohorts | Distributed and Represented, by tokenization type | `rwa-distributed` and `rwa-represented`. The type is an asset attribute that needs steward evidence (role, document, review date). Without it the asset is `unclassified` and outside both cohorts. |
| Ranking value | Bridged supply × NAV per token | `rwa_nav_value` = supply × issuer NAV per token, exact (#163), in both cohorts |
| Supply | On-chain bridged supply | Supply netted per #164. A distributed asset's supply must be chain-observed. A represented asset's supply may be platform-reported with steward evidence, because its tokens cannot leave the platform. |
| NAV | Issuer-reported | Issuer-reported NAV per token with its valuation date and, optionally, its series. Non-USD NAV needs FX for the valuation date. |
| Stale NAV | Forward-projected from the last known value | **Withheld** as `stale-nav` past the NAV budget; the last value is kept only as dated history |
| Stablecoins | Excluded from RWA figures | `excluded-stablecoin`: catalogued, not eligible, counted in the fungible total |
| Bridges | Lock balances subtracted | Bridged legs netted against escrow (#164 rules 1.1.0); unreconciled supply is withheld |
| Market price, fund NAV | Not a headline basis | Comparison measures only (`rwa_market_value`, `rwa_fund_nav`) in `comparisons`, with the market/NAV-value ratio and the token's share of fund NAV. Never ranked. |

The transform is stricter than RWA.xyz in three places, each deliberate (#164, #171): nothing unknown becomes zero, and nothing stale is presented as current.
- It does not carry a stale NAV forward.
- It withholds unreconciled supply.
- It requires evidence for each asset's tokenization type.

Rules 2.1.0 keep every value above and add one rule: a snapshot uses only steward evidence reviewed by its date. A type or an observation reviewed later is `type-reviewed-after-snapshot` or `curated-reviewed-after-snapshot`, so rebuilding an old snapshot cannot include what it could not have known. An excluded NFT collection also carries its review state.

Rules 1.0.0 ranked three separate measures (`rwa_distributed` = supply × market price, `rwa_represented` = an issuer-stated amount, and `rwa_nav` = fund NAV). Those cohorts and measure names are retired.

### Where the cohorts are served

`GET /api/v1/rankings/rwa-distributed` and `GET /api/v1/rankings/rwa-represented`. The value is `rwa_nav_value`, never a capitalization key. A snapshot stores each row's NAV evidence (`inputs.rwa`, built by `navEvidence()`), and the answer serves it as `valuation`. No snapshot of either cohort is published.

## 3. Still open (the owner's, not set here)

1. **The Represented boundary.** RWA.xyz's eligibility rules exclude assets that "only reference blockchain for recordkeeping", but where Represented ends is not defined ([coverage](https://docs.rwa.xyz/methodology/coverage)). Reclassification history (backfilled or preserved) was not found.
2. **Which NAV series.** Transaction NAV and mark-to-market NAV (DOLXX), and the daily checkpoint and continuous extrapolated price (USTB), have different time meanings. The transform takes one series per asset, with its valuation date. Which series, per issuer, is a steward decision recorded with evidence.
3. **NAV age budget.** RWA.xyz states none. Ours (`navBudgetMs`) stays unset until a baseline is measured, and while it is unset nothing is ranked; the tests use a labelled fixture value.

## 4. Not claimed

The sources above were read, not ingested: no RWA.xyz or issuer data enters this repository. Every figure in `test/cohort-transforms.mjs` is synthetic.
