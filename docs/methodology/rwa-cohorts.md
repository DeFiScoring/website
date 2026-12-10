# RWA size cohorts: definitions and sources

Status: **draft for decision** (#171). Transform: `worker/lib/cohort-transforms.js` (`COHORT_TRANSFORMS_VERSION` 1.0.0).

#171 asked for working definitions to be written only after the referenced distributed/represented framework had been read. That framework is RWA.xyz's. This note quotes it from primary sources, retrieved 11 December 2026. It sets out how the current transform differs from that framework and lists the decisions still open. Nothing here is measured data, and no budget or threshold value is set.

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

## 2. How the current transform differs

| Topic | RWA.xyz | Transform 1.0.0 today |
|---|---|---|
| distributed / represented | An asset's tokenization type (transferability) | Two separate **measures**: `rwa_distributed` = chain-observed supply × market price; `rwa_represented` = an issuer-stated represented amount |
| Ranking value | Bridged supply × issuer NAV per token, for both types | Three cohorts, one per measure, including `rwa_nav` = issuer- or administrator-reported fund NAV with its valuation date |
| Stale NAV | Forward-projected from the last known value | **Withheld** as `stale-nav` past the NAV budget; the last value is kept only as dated history |
| Stablecoins | Excluded from RWA figures | `inFungibleTotal` rows are ranked but kept out of the cohort total (the fungible total already counts them, #164) |
| Bridges | Lock balances subtracted | Bridged legs are netted against escrow (#164 rules 1.1.0); unreconciled supply is withheld |

The transform is stricter than RWA.xyz in two places:
- it does not carry a stale NAV forward;
- it withholds unreconciled supply.

Both are deliberate (#164, #171): "nothing unknown becomes zero", and nothing stale is presented as current.

## 3. Open decisions (the owner's, not set here)

1. **Cohort structure.** Should cohorts split by tokenization type (distributed vs represented), each valued at supply × NAV per token, as in RWA.xyz? Or should the three current measures stay? Following RWA.xyz would make the type an asset attribute (with its own evidence and review date), and NAV per token × supply the one ranking value. Market-price value would remain a display-only comparison, beside the existing divergence block.
2. **The Represented boundary.** RWA.xyz's eligibility rules exclude assets that "only reference blockchain for recordkeeping", but where Represented ends is not defined ([coverage](https://docs.rwa.xyz/methodology/coverage)). Reclassification history (backfilled or preserved) was not found.
3. **Which NAV series.** Transaction NAV and mark-to-market NAV (DOLXX), and the daily checkpoint and continuous extrapolated price (USTB), have different time meanings. The transform takes one series per asset, with its valuation date. Which series, per issuer, is a steward decision recorded with evidence.
4. **NAV age budget.** RWA.xyz states none. Ours (`navBudgetMs`) stays unset until a baseline is measured; the tests use a labelled fixture value.

## 4. Not claimed

The sources above were read, not ingested: no RWA.xyz or issuer data enters this repository. Every figure in `test/cohort-transforms.mjs` is synthetic.
