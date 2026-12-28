---
layout: default
title: Scoring Methodology
permalink: /methodology/
description: "How DeFi Scoring computes the 300–850 wallet score from five on-chain pillars, and the separate 0–100 protocol safety score."
toc: true
crumb: Methodology
---


<div class="legal-page" markdown="1">

# DeFi Scoring Methodology

<div class="legal-meta">Wallet score model {{ site.defi.model_version }} · <a href="#model-versioning">version history</a></div>

DeFi Scoring publishes **two separate scores**. They answer different questions, run on different data, and are never mixed:

| Score | Range | Direction | Subject | Endpoint |
| :--- | :--- | :--- | :--- | :--- |
| **Wallet Score** | 300 – 850 | Higher = stronger on-chain record | A single wallet address | `GET /api/wallet-score` |
| **Protocol Safety Score** | 0 – 100 | Higher = safer | A DeFi protocol | `GET /api/score/{slug}` |

Most of this page documents the **wallet score**, which is what the dashboard, the trend chart, and the public badge all display. The protocol score is documented separately in [section 3](#protocol-safety-score-0100). Asset risk ratings, which run on a demo model and are not published, are described in [section 7](#asset-risk).

**Related documents**

- [Models](/methodology/models/): every scoring model, with its version, intended use and known limits.
- [API reference](/api/): the same scores as JSON.

## What the numbers mean {#what-the-numbers-mean}

Each scale has its own direction and its own bands. The [asset risk rating](#asset-risk) is a demo and is not published.

| Scale | Bands |
| :--- | :--- |
| **Wallet Score**<br>300 – 850, higher is better<br>[Wallet bands](#bands) | <span class="band-dot" style="background:#2bd4a4"></span>**Excellent** 720 – 850<br><span class="band-dot" style="background:#00f5ff"></span>**Good** 660 – 719<br><span class="band-dot" style="background:#facc15"></span>**Fair** 580 – 659<br><span class="band-dot" style="background:#ff5d6c"></span>**Poor** 300 – 579 |
| **Protocol Safety Score**<br>0 – 100, higher is safer<br>[Protocol bands](#protocol-bands) | <span class="band-dot" style="background:#2bd4a4"></span>**Green** 80 – 100<br><span class="band-dot" style="background:#facc15"></span>**Yellow** 50 – 79<br><span class="band-dot" style="background:#ff5d6c"></span>**Red** 0 – 49 |
| **Asset risk rating** (demo, not published)<br>0 – 100, higher means more risk<br>[Rules for asset ratings](#asset-risk-ratings-bands-and-withholding-specification) | **Low**, **Moderate**, **Elevated**, **High** and **Severe risk**, from least to most risk. The ranges are not set yet. |

- **A band is a range of its scale, and no more than that.** It puts scores in order. It is not a probability, and it does not say that a wallet or a protocol is safe.
- **Bands of different scales cannot be compared.** 80 on one scale and 80 on another say nothing about each other.
- **Both published scores carry the same caution.** Not yet validated against outcomes. It does not state a probability of default, loss or exploit.
- **"Not scored" is not a low score.** It means that too little was found, or could be read, to give a score. See [when a wallet gets no score](#when-we-do-not-produce-a-score) and [when a protocol gets no score](#missing-inputs-and-abstention).

---

## 1. Wallet Score (300–850)

Not yet validated against outcomes. It does not state a probability of default, loss or exploit.

The wallet score is a rule-based index computed from on-chain activity only. It has not been validated against outcomes and is not a basis for a lending decision. There is no off-chain data, no KYC, no self-reported input, and no manual override.

### 1.1 Chain coverage

By default the score is computed across the five **Tier 1** chains:

**Ethereum · Optimism · Arbitrum One · Base · Polygon**

Passing `?tier=all` extends the scan to all eleven supported chains, adding BNB Chain, Avalanche, Gnosis, Linea, Scroll, and zkSync Era. `?chains=` accepts an explicit comma-separated list.

One pillar is not multi-chain by construction: **governance** reads Snapshot, which is chain-agnostic. **Account age** queries all five Tier 1 chains regardless of the requested tier, since a wallet's age is a property of its whole history rather than of the chains being scored. When one of them cannot be read, the result names it.

### 1.2 Real signals vs. neutral defaults

Every pillar is tagged `real: true` or `real: false` in the API response.

- **`real: true`** — we found data and scored it.
- **`real: false`** — the signal was absent or the source failed. The pillar falls back to a **neutral 50**, never an invented number, and is not counted as live data.

The dashboard keeps those two cases apart. A pillar that was read and has nothing in it, such as loan reliability for a wallet without loans, reads *"no activity found"*. A pillar whose source did not answer reads *"could not be read"* and is marked estimated.

A neutral 50 is deliberately mid-range: it neither rewards nor punishes a wallet for a signal we could not observe.

**Coverage** summarises this in one number: the summed weight of the pillars backed by real data, from 0 to 1. A wallet whose loan reliability could not be observed but whose other four pillars were all found scores `0.65` coverage — the missing pillar carries 35% of the composite.

The dashboard shows this as *"Score based on N% live data"* beside the band, dimmed normally and amber below 60%, and names the pillars that are not on live data: those with no activity, and those that could not be read. A score resting largely on neutral defaults is not wrong, but it is a weaker claim than one backed by observation, and it should be legible as such rather than presented identically.

### 1.3 The five pillars

<div class="pillar-grid">
  <div class="pillar"><div class="weight">35%</div><h4>Loan Reliability</h4><p>Aave V3, Spark, Compound V3 and Morpho Blue health factors across chains.</p></div>
  <div class="pillar"><div class="weight">25%</div><h4>Portfolio Health</h4><p>Diversification, portfolio size, multi-chain presence.</p></div>
  <div class="pillar"><div class="weight">15%</div><h4>Liquidity Provision</h4><p>USD value of live Uniswap V3 concentrated liquidity.</p></div>
  <div class="pillar"><div class="weight">15%</div><h4>Account Age</h4><p>Days since the wallet's first transaction on a Tier 1 chain.</p></div>
  <div class="pillar"><div class="weight">10%</div><h4>Governance</h4><p>Snapshot voting record across DAOs.</p></div>
</div>

Each pillar produces a **0–100** sub-score. The weights sum to exactly 1.00.

#### A. Loan Reliability — 35%

**Input:** every Aave V3, Spark, Compound V3 and Morpho Blue position found on the scanned chains — collateral, debt, and health factor. Spark is an Aave V3 fork whose pool reports the same health factor with the same semantics, so its positions flow through the identical logic with no conversion.

We score the **riskiest** position, not the average: the lowest health factor across all chains and protocols sets the band. A wallet that is safe on four chains and about to be liquidated on a fifth is a liquidation risk.

Aave reports a health factor directly. Compound V3 has no equivalent view, so
one is derived on the same definition — risk-adjusted collateral divided by
debt — from Comet's own price feeds and each collateral asset's liquidation
collateral factor. Both protocols therefore land on one scale and share the
bands below, with no conversion factor.

| Condition | Sub-score | Coverage |
| :--- | :--- | :--- |
| No Aave V3, Spark, Compound V3 or Morpho Blue position on any chain | 50 | `real: false` |
| Borrowing, but the collateral backing it could not be read | 50 | `real: true` |
| Borrowing, but the borrowed token's price could not be observed (and Comet does not report the account liquidatable) | 50 | `real: true` |
| Supplying with **zero debt** | 80 | `real: true` |
| Lowest HF ≥ 3.00 | 95 | `real: true` |
| Lowest HF 2.00 – 3.00 | 85 | `real: true` |
| Lowest HF 1.50 – 2.00 | 65 | `real: true` |
| Lowest HF 1.25 – 1.50 | 40 | `real: true` |
| Lowest HF 1.00 – 1.25 | 20 | `real: true` |
| Lowest HF < 1.00 (liquidatable) | 0 | `real: true` |

A zero-debt supplier scores 80 rather than 100 by design: successfully managing a leveraged position is a stronger credit signal than never borrowing at all.

The unreadable-collateral row is deliberately neutral rather than optimistic
or punitive. When a Compound borrow is visible but its backing is not, scoring
it as safe would guess in the wallet's favour and scoring it as liquidatable
would guess against it; the amount is reported as `unassessableDebtUsd` so the
gap is visible rather than absorbed.

Compound V3 debt and supply are denominated in the market's base token (USDC
in every market scanned today). They are valued at the price the market itself
uses — its `baseTokenPriceFeed()` read through `getPrice()` — not at $1 a token,
so a depeg moves the health factor. When that price cannot be read, the
position keeps its token amount but has no USD value: it is counted in
`unpricedDebtPositions`, left out of the USD totals, and the score is marked
partial (`compound-v3:price` in its failed inputs) rather than stored as
complete. Such a borrow is never read as a zero-debt supplier.

#### B. Portfolio Health — 25%

**Input:** priced token balances from the portfolio scan.

Three components combine:

<div class="formula">
portfolio_health = min(100, round(diversity × 0.5 + size × 0.5 + chain_bonus))
</div>

**Diversity** — the share of the portfolio held in the single largest position. Concentration is fragility.

| Top position share | Diversity |
| :--- | :--- |
| > 95% | 20 |
| 80 – 95% | 45 |
| 60 – 80% | 65 |
| 40 – 60% | 80 |
| ≤ 40% | 95 |

**Size** — portfolio depth distinguishes a real user from a burner address. It intentionally caps at $10k, because the goal is to detect genuine engagement, not to reward whales.

| Portfolio value | Size |
| :--- | :--- |
| ≥ $10,000 | 95 |
| $1,000 – $10,000 | 80 |
| $250 – $1,000 | 60 |
| $50 – $250 | 35 |
| < $50 | 10 |

**Chain bonus** — `+10` for activity on 3 or more chains, `+5` for 2, otherwise `0`.

If no portfolio value is detected at all, the pillar is `real: false` at a neutral 50.

#### C. Liquidity Provision — 15%

**Input:** the **USD value** of live Uniswap V3 liquidity — positions still holding liquidity — summed across the scanned chains. Where that value cannot be resolved the pillar falls back to counting live positions, and says so.

Uniswap V3 does not burn the position NFT when a position is fully withdrawn, so counting NFTs over-counts: a wallet that closed ten positions still holds ten tokens. Where the infrastructure allows it, each position is read and only those with non-zero liquidity are counted. A wallet holding nothing but closed positions therefore scores as having no LP exposure, and the rationale says the NFTs were found but are empty rather than implying the wallet never provided liquidity.

Two limits apply to that resolution. Up to 20 positions per chain are examined, and beyond that the count is reported as a floor rather than a total. Where the per-position read is unavailable, the raw NFT count stands — and the pillar says so explicitly instead of presenting the number as live positions. A chain where even the count could not be read is named in the rationale; it never reads as a chain without positions.

Each position's token amounts are derived from its liquidity, its tick range and the pool's current price — the standard concentrated-liquidity formulas — then priced. A position is only valued when **both** of its tokens can be priced: valuing one leg and reporting it as the total would understate by roughly half while looking like a real number, so an unpriceable position is reported as unvalued instead.

| Live liquidity (USD) | Sub-score | Coverage |
| :--- | :--- | :--- |
| ≥ $250,000 | 95 | `real: true` |
| $50,000 – $249,999 | 85 | `real: true` |
| $10,000 – $49,999 | 75 | `real: true` |
| $1,000 – $9,999 | 65 | `real: true` |
| $100 – $999 | 55 | `real: true` |
| < $100 | 50 | `real: true` |
| No live position | 50 | `real: false` |

When no position could be valued, the older count-based banding applies instead — ≥20 positions 95, 5–19 80, 2–4 65, 1 50 — and the rationale states that the score rests on a count, not on capital.

A further **+5** (capped at 100) applies when liquidity exists on two or more chains.

Note that a dust position and no position both land near 50 — the difference is the coverage flag, which is what the dashboard reads.

#### D. Account Age — 15%

**Input:** the timestamp of the wallet's earliest transaction on any Tier 1 chain.

All five chains are queried in parallel and the **oldest** answer wins, so a wallet that started on an L2 keeps that age, and one that later bridged to Ethereum does not have its history reset to the bridging date. The chain the age came from is named in the pillar's rationale.

| Age since first transaction | Sub-score | Coverage |
| :--- | :--- | :--- |
| ≥ 3 years | 100 | `real: true` |
| 1 – 3 years | 85 | `real: true` |
| 6 – 12 months | 70 | `real: true` |
| 1 – 6 months | 50 | `real: true` |
| < 30 days | 25 | `real: true` |
| No transaction history on any Tier 1 chain | 20 | `real: true` |
| No transaction found, but some chains were not read | 50 | `real: false` |
| Every chain's lookup failed | 50 | `real: false` |

"No history found" is a real, observed answer and is scored as such, but only when all five chains gave it. "Lookup failed" is not an answer: the wallet may live on the one chain that was not read. Without a date the age is then unknown, and the pillar goes neutral.

**When a chain is not read.** The block explorer that gives these dates answers a limited number of requests a second, and some of its plans leave chains out. A chain it does not answer is looked up at a second source, where one is set up, and an explorer that was only busy is asked again a moment later. If a chain is still unread, the date found on the others is a **lower bound**: the wallet is at least that old. The sub-score uses that date, the rationale begins with "At least", and it names the chains.

A chain that gave no answer makes the score partial, and a partial score is not stored. There are two exceptions. A wallet in the top row of the table keeps its sub-score, because no older date could raise it. And a chain that the explorer's plan leaves out is missing for every wallet alike: a score with a date from another chain is stored, with the limit stated in its rationale.

The oldest date is kept for 30 days, together with the chains that have answered. A later scan asks only the others.

#### E. Governance — 10%

**Input:** the wallet's Snapshot voting record (up to 1,000 votes), plus the number of distinct DAOs voted in.

| Snapshot votes | Sub-score | Coverage |
| :--- | :--- | :--- |
| ≥ 100 | 100 | `real: true` |
| 25 – 99 | 90 | `real: true` |
| 5 – 24 | 75 | `real: true` |
| 1 – 4 | 55 | `real: true` |
| 0 | 30 | `real: true` |
| Snapshot unavailable | 50 | `real: false` |

A confirmed zero-vote record scores 30 — below the neutral 50 — because non-participation is itself a (weak, lightly weighted) signal. A Snapshot outage is not, and returns neutral.

### 1.4 The composite formula

The five pillars fold into a raw health score `Hs` on a 0–100 scale, which is then mapped linearly onto the 300–850 range:

<div class="formula">
Hs = 0.35·Lr + 0.25·Ph + 0.15·Lp + 0.10·Gv + 0.15·Ag<br>
base = round(300 + (Hs ÷ 100) × 550)
</div>

The raw `Hs` value is returned in the API payload as `raw_h_s`, so any published score can be recomputed from its pillars.

### 1.5 Adjustments

Four adjustments apply to the base score. Each one that fires is listed explicitly in the `adjustments` array of the response, with its name, delta, and the value that triggered it — so a score is always fully reconstructable.

| Adjustment | Delta | Condition |
| :--- | :--- | :--- |
| `aave_safe_lender` | **+50** | Lowest Aave health factor **> 2.0** |
| `multichain_user` | **+30** | Portfolio active on **3 or more chains** |
| `over_concentrated` | **−50** | Largest single position **> 80%** of portfolio |
| `liquidation_risk` | **−150** | Any Aave health factor **< 1.0** |

The liquidation penalty is deliberately the largest single term in the model — larger than any pillar's full contribution — because an under-collateralised position is an active, time-sensitive risk rather than a historical pattern.

Adjustments are applied to the base score, and the result is then **clamped to the 300–850 range**. A wallet cannot fall below 300 or exceed 850 regardless of how many adjustments stack.

<div class="formula">
score = clamp(300, base + adjustments, 850)
</div>

### 1.6 Bands

| Band | Range | Notes |
| :--- | :--- | :--- |
| <span class="band-dot" style="background:#2bd4a4"></span>**Excellent** | 720 – 850 | |
| <span class="band-dot" style="background:#00f5ff"></span>**Good** | 660 – 719 | |
| <span class="band-dot" style="background:#facc15"></span>**Fair** | 580 – 659 | |
| <span class="band-dot" style="background:#ff5d6c"></span>**Poor** | 300 – 579 | |
| <span class="band-dot" style="background:#7c8a9b"></span>**Not scored** | — | [See §1.7](#when-we-do-not-produce-a-score) |

These four thresholds are defined once in the scoring engine and mirrored everywhere a band is displayed — dashboard, badge, and landing page — so the same wallet always reads the same band on every surface.

### 1.7 When we do not produce a score

<div class="callout" markdown="1">
**A wallet we cannot score returns `scored: false` and `score: null` — never an invented number.**
</div>

A wallet with almost no history is *unscorable*, not *poor*. Emitting a low number for an address we know nothing about would be a fabrication, and it would be indistinguishable from a genuine low score.

Two conditions produce an unscored result:

- **`no_onchain_history`** — our sources responded, and the wallet has no footprint: no portfolio value, no tokens, no DeFi positions, no governance votes, and no transaction found on a Tier 1 chain. A brand-new address lands here. If something could not be read, such as the transaction history of some chains, the explanation names it.
- **`data_unavailable`** — no data source responded, or no footprint was found but the balances could not be read on a single chain (RPC outage, rate limiting, missing API key). The explanation says what was not read. Scoring on zero real signals would grade our infrastructure rather than the wallet. A first-transaction date remembered from an earlier scan is not a response: when it is the only signal, the wallet is still unscored.

In both cases the response still includes **all five pillars** with their coverage flags and rationale, plus a plain-language `explanation`, so the dashboard can show exactly what was checked and what was found.

Unscored results are **not written to score history**. They do not appear in the trend chart, and the public badge continues to read "no scan yet" rather than displaying a placeholder number.

### 1.8 Persistence

A scored result is written to the wallet's score history, which backs the trend chart and the public badge at `/badge/{address}.svg`. The stored row keeps the pillar sub-scores, the raw `Hs`, the band, and the adjustment list alongside the final number. A result with a failed input is returned as `partial` and is not written: an outage would otherwise look like a change in the wallet. Wallets with active alert rules are additionally re-scored on a schedule (roughly daily, stalest first), so their trend history and score-change alerts work without anyone pressing scan.

### 1.9 Model versioning

A score is only comparable to another score produced by the same model, so every score carries a **model version** — currently `2026.11` — and every stored row records the version that produced it.

The version is incremented whenever a change would move an existing wallet's score without its on-chain position having changed: new or reweighted pillars, changed banding, new adjustments, or a new data source feeding an existing pillar. It is *not* incremented for bug fixes that only affect which wallets can be scored at all, nor for refactors.

Where a wallet's history spans a model change, the trend chart marks the boundary rather than drawing the step as though the wallet had moved. Rows written before versioning existed carry no version; those are left unmarked, since the absence of a recorded version is not evidence that the model changed at that point.

**Version history.** Newest first.

- `2026.11` — Morpho Blue joined the loan-reliability pillar. Morpho has no account-level health factor because it has no account-level position: its markets are isolated, so one is derived per market from collateral, oracle price and LLTV on the same definition Aave publishes, and the riskiest sets the band. A wallet borrowing only on Morpho was previously unscorable on this pillar.
- `2026.10` — liquidity provision moved from counting live Uniswap V3 positions to valuing them in USD. A wallet holding twenty dust positions previously outscored one holding a single seven-figure position; that is now reversed.
- `2026.09` — account age became multichain (the oldest first-transaction across all Tier 1 chains, where it previously read Ethereum alone), and liquidity provision began counting only live Uniswap V3 positions rather than position NFTs held. Both changes can move a wallet's score without any on-chain action by the wallet, which is precisely what a version boundary exists to mark.
- `2026.08` — the first versioned model: five pillars as documented on this page.

The dates each version was in use, and the coverage and corrections of published ratings, are on the [model and coverage history](/methodology/history/) page. Validation results are on the [model validation](/methodology/validation/) page.

---

## 2. Wallet Score Limitations

- **A fixed protocol list.** Two of the five pillars read specific protocols: loan reliability covers Aave V3, Spark, Compound V3 and Morpho Blue, and liquidity provision covers Uniswap V3. A wallet that borrows exclusively on a protocol outside that list scores `real: false` on loan reliability and receives a neutral 50 — not a penalty, but not credit for that activity either.
- **Morpho positions are discovered from borrow history, on Ethereum only.** Morpho Blue publishes no on-chain index of a user's markets, so we find them by scanning `Borrow` logs for the wallet — one request per chain, so it is spent on Ethereum, where the great majority of Morpho's TVL sits. Positions on other chains are reported as **not checked**, never as absent. A wallet that supplies collateral without ever borrowing is not detected, and a wallet in more than eight markets has only its most recent eight read — the reported health factor is then the riskiest of those, not necessarily of all. If the first log source does not answer, a second one is asked. If neither answers, the scan is a failed input, never "no debt".
- **Compound collateral without a borrow is invisible.** Comet's position check keys off the base-asset balance, which is zero for an account that has deposited collateral but not borrowed against it. Such a wallet reads as having no Compound position. It is also the case where nothing is at risk.
- **Account age stops at Tier 1.** All five Tier 1 chains are queried, but a wallet whose entire history predates its Tier 1 activity — living only on Gnosis, Linea, zkSync Era or another Tier 2 chain — is still under-rated.
- **An account age can be a lower bound.** When a Tier 1 chain was not read, the age counts from the oldest date found on the others, and the wallet may be older. The rationale then says "At least" and names the chains.
- **Uniswap V3 positions are read on four chains.** Ethereum, Optimism, Arbitrum and Polygon. On Base and BNB Chain the Uniswap contracts have other addresses, which the scan does not read yet. A position there is reported as **not checked** and does not count towards the score, so a wallet that provides liquidity only on Base keeps the neutral 50.
- **LP valuation needs a node.** Valuing positions costs six batched reads per chain; without a node for a chain the worker cannot batch them affordably and the pillar falls back to counting positions. The rationale says which basis was used, so a count-based score is never mistaken for a statement about capital.
- **Point-in-time.** The score reflects the moment of the scan. A health factor can deteriorate within a single block.
- **Prices depend on third-party feeds.** When every price tier is unavailable, tokens are still detected but unpriced, and portfolio health degrades to `real: false`.
- **No Sybil resistance.** The score describes an address, not a person. One person may hold many addresses, and one address may be controlled by many people.

A wallet score is an analytical signal, **not a creditworthiness guarantee and not financial advice** — see the [Financial Disclaimer](/disclaimer/).

---

## 3. Protocol Safety Score (0–100)

Not yet validated against outcomes. It does not state a probability of default, loss or exploit.

A separate, coarser score covering **protocols** rather than wallets, served from `GET /api/score/{slug}` and cached for six hours. **Higher means safer.** It is a point-in-time reading, not a forecast, and it is not on the wallet scale: a protocol at 80 and a wallet at 800 say nothing about each other. Coverage (the share of inputs observed) is a separate quantity again and is not model confidence.

<div class="formula">
S = 0.4 · Trust + 0.3 · Liveness + 0.3 · Security
</div>

### 3.1 Trust — 40%

Half from contract age, half from audit count.

- **Age component** — scales linearly from 0 to 50 across the first two years of contract life, then caps.
- **Audit component** — 50 for two or more audits, 25 for one, 0 for none. Audit counts come from DeFiLlama.

### 3.2 Liveness — 30%

- **TVL-to-market-cap ratio** — up to 50 points, capped at a ratio of 2.0. When market cap is unavailable, a non-zero TVL earns partial credit of 25.
- **7-day TVL stability** — 50 points for flat or growing TVL, scaling down to 0 at a 20% or worse seven-day decline. When the seven-day change cannot be computed (no history, a single point, points that are not about seven days apart, a history that ended more than seven days ago, or a zero starting value) the component earns **no points** and is reported as `unavailable` or `insufficient`; it is not treated as stable.

### 3.3 Security — 30%

Source-verification signals only:

- **+60** — contract source code is verified on the block explorer.
- **+40** — contract is not a proxy. Upgradeable proxies score 0 here, reflecting that their logic can change.

If source code cannot be retrieved, the pillar is `unavailable`: it earns no points, its value is `null`, and it is flagged `real: false`.

### 3.4 Missing inputs and abstention

Every component (contract age, audit count, TVL ratio, TVL stability, source verification, proxy status) reports a data status, and a component that was not observed earns **no points**. There are no neutral defaults.

| Status | Meaning |
| :--- | :--- |
| `observed` | The source answered with a value. |
| `observed_zero` | The source answered, and the value is zero. |
| `partial` | Part of the input was missing, and a stated rule for that case was used. |
| `unavailable` | The source could not be read. |
| `insufficient` | The sources answered, but with too little to score. |

**Coverage** is the share of the composite weight backed by an observed component (contract age and audit count 20% each, TVL ratio and stability 15% each, source verification 18%, proxy status 12%). Below **50% coverage the score is withheld**: `score` and `band` are `null` and `status` is `insufficient`. At or above it, the score is the points actually earned and `status` is `partial` whenever coverage is below 100%. A missing component lowers the score rather than being guessed, so a partial score should be read together with its coverage.

An upstream that cannot be read at all — timeout, HTTP error, a body that is not a protocol object — is `unavailable`, answers HTTP 502. That answer and a withheld score are kept for five minutes, with no number in them, so an outage does not send every request upstream. A complete score is cached for six hours, and a partial score for two minutes. The 50% threshold is provisional and under review.

### 3.5 Protocol bands

| Band | Range |
| :--- | :--- |
| <span class="band-dot" style="background:#2bd4a4"></span>**Green** | 80 – 100 |
| <span class="band-dot" style="background:#facc15"></span>**Yellow** | 50 – 79 |
| <span class="band-dot" style="background:#ff5d6c"></span>**Red** | 0 – 49 |

Wherever this score is shown, the band has one of these three names. The words "low risk" and "high risk" belong to the [asset risk rating](#asset-risk), where a higher number means more risk.

### 3.6 Protocol score limitations

This model reads **three signals**: contract age, audit count, and source verification, plus TVL movement. It is a coarse screen, not a security review.

It does **not** analyse admin-key custody, timelock configuration, oracle design, or governance-token distribution, and it does not perform static analysis of contract logic. A green band means a protocol is old, audited, verified, and financially stable — not that it is safe.

Contract-level pattern analysis is available separately through the AI contract auditor (`POST /api/audit`), which reviews Solidity source for centralisation, upgradeability, and oracle-risk patterns. **Its output does not feed this score.**

---

## 4. Data Sources

| Source | Used for |
| :--- | :--- |
| **Etherscan v2 API** | Native and token balances, contract calls, first-transaction age, source verification |
| **Our own nodes** | Where one is set up: native balances, contract calls and event logs |
| **Aave V3 contracts** | Health factor, collateral, debt (read directly on-chain) |
| **Spark (SparkLend) contracts** | Health factor, collateral, debt (read directly on-chain — same ABI as Aave V3) |
| **Morpho Blue contracts** | Per-market position, market state and oracle price (read on-chain); markets discovered from the wallet's `Borrow` logs |
| **Compound V3 (Comet) contracts** | Supply, borrow, per-asset collateral, price feeds, liquidation collateral factors (read directly on-chain) |
| **Uniswap V3 contracts** | Position counts and per-position liquidity (read directly on-chain) |
| **CoinGecko** | Token pricing (first tier) |
| **DefiLlama** | Token pricing (second and third tiers), protocol TVL, market cap, audit counts |
| **Snapshot** | Wallet governance voting records |
| **Cloudflare Workers AI** | Narrative summaries and the separate contract auditor — never score inputs |

The wallet score is computed at request time from these sources. It is never set, adjusted, or overridden by hand. These sources do not feed the demo asset risk ratings in [section 7](#asset-risk).

---

## 5. Changes to this page (version 2.0) {#changes-in-version-20}

This is the version of the page, not of a model. Model versions are listed in [section 1.9](#model-versioning).

Version 1.0 of this page described a four-pillar protocol model (Security 35% / Decentralization 30% / Market 25% / Maturity 10%) and a 0–100 protocol rating as the platform's primary score. That model was never the one in production: the wallet score has always used the five pillars documented in section 1, and the protocol score has always used the three pillars in section 3.

This version documents what the code computes. Where version 1.0 described signals we do not collect — timelock detection, admin-key custody analysis, oracle reliability grading, whale-concentration analysis of protocol TVL — those claims have been removed rather than restated, and the limitations sections now say plainly what each model does not look at.

---

## 6. Asset Risk Ratings: Bands and Withholding (specification)

This is the rule set for ratings that will be published later. The demo ratings that exist today are described in [section 7](#asset-risk).

<div class="callout" id="readiness-review" markdown="1">
**No asset risk rating is published yet.** This section is the rule set a rating must pass before it can appear. The readiness review checks that a model has a model card, a list of exclusions, an order of data sources, test cases and rules for its confidence, each signed off by a second reviewer. Until a class has a model version that has passed it, every asset in it is shown as **Not scored**, the same label the wallet score uses when it abstains.
</div>

**What the number is.** Asset risk is a *risk severity*: higher means more risk, the opposite direction to the Protocol Safety Score and unrelated to the wallet scale. Every rating states its time horizon (for example 30 days, or point in time). Bands are ordinal descriptions, not probabilities of loss; no probability is published until outcome validation supports it.

**Bands.** Five, from least to most severe: *Low risk*, *Moderate risk*, *Elevated risk*, *High risk*, *Severe risk*. The cut-offs between them are parameters of each class model version, set after baseline measurement and published with the version. Changing a cut-off creates a new model version. Near a boundary, a band changes only once the value has moved a stated number of points past it (hysteresis), so a subject sitting on a line does not flip back and forth.

**When an asset enters the rated universe (onboarding).** An overall rating requires: a minimum number of required dimensions assessed, minimum coverage, a minimum number of independent sources, a maximum input age, and a minimum history length. These thresholds are not set yet. They will be published here with an effective date after baseline measurement. Until they are set, the class is treated as not ready.

**Partial publication.** Individual dimensions that were assessed may be shown while the overall rating is withheld. An overall rating is never computed by filling a missing dimension with a neutral or average value.

**Why a rating is withheld.** Each withheld result carries one primary reason code (and any secondary ones), from this list, in this order of precedence:

| Code | Meaning |
| :--- | :--- |
| `subject_tombstoned` | The subject has been merged, migrated or removed. |
| `subject_excluded` | The subject matches an exclusion listed in the class model card. |
| `subject_model_mismatch` | The model version does not cover this subject type or class. |
| `override_withholding` | An active override with a recorded reason and an expiry withholds the rating. |
| `class_model_not_ready` | No model version for this class has passed its readiness review, or its thresholds are not set. |
| `below_onboarding_threshold` | The subject does not yet meet the minimum evidence to be rated. |
| `required_dimension_insufficient` | A required dimension could not be assessed. |
| `sources_in_conflict` | Sources disagree beyond tolerance and the conflict is unresolved. |
| `input_stale` | A required input is older than its maximum age. |

**How ratings are published.** The wallet score and the Protocol Safety Score are computed at request time: each response is calculated when it is asked for, and the wallet's stored history keeps what was returned. Asset risk ratings will work differently. They are published as a **published snapshot**: one immutable set of ratings for a defined group of assets as of a stated time, under a named model version. Every rating carries the snapshot it belongs to, its as-of time and its model version, and can be traced back to the observations behind it. A snapshot is never edited. A correction is published as a revision, and the original stays readable, marked as superseded. If a run fails its checks, the previous complete snapshot stays current and is shown with its age.

**Overrides (specification).** A reviewer can place an override on an asset rating for a recorded reason, such as a material incident or a source dispute. An override can do only two things: withhold the rating, or hold one dimension at or above a stated severity. It can never make a rating more favourable than the model output. Every override must have a reason code, a written reason, at least one linked piece of evidence, an approval reference and an expiry date. Once the expiry passes, the override stops applying at the next publication; extending it means recording a new override. An override counts for a snapshot only if it was recorded by that snapshot's as-of date, so a start date set in the past never changes a published snapshot, a re-run of it, or a correction of it. An override is never silent: each affected rating shows the override, its reason code and its expiry. The wallet score is not subject to overrides.

"Onboarding" here means admitting a subject to the rated universe. It is not advice on whether anyone should hold, list or accept an asset.

## 7. Asset risk ratings (demo model) {#asset-risk}

This section describes the demo ratings. The rules that a published rating must meet are in [section 6](#asset-risk-ratings-bands-and-withholding-specification).

Asset risk ratings for individual assets are being built on a **demo model with synthetic data**. Where they appear, on the asset research pages, every asset, figure and source behind them is invented, and none of them is a live or published rating.

Every model, with its version, the state of its [readiness review](#readiness-review), its intended use and its known limitations, is on the [models page](/methodology/models/).

An asset risk rating is a **risk severity from 0 to 100** for one asset, as of a stated date, over a stated horizon (30 days in the demo data). **Higher means more risk.** That is the opposite direction to the Protocol Safety Score in [section 3](#protocol-safety-score-0100), where higher means safer, and it is a different subject and scale from the 300–850 wallet score. A severity is never compared with, or combined into, either of them.

Each rating also states its own **model confidence** (low, medium or high) and its own **coverage**, the share of the model's inputs that were observed for that asset. Those are separate quantities with their own labels; neither is part of the severity number.

### 7.1 Ranking and ties {#ranking}

Assets are ranked within one cohort. Fungible tokens are ranked by circulating capitalization. Real-world assets have their own list, ordered by value at the issuer's net asset value, and NFT collections have theirs, ordered by an indicative value (floor price × eligible supply). Neither of those is a market capitalization. A stablecoin that also represents a real-world asset is ranked once, with the fungible tokens. Rank measures size, not quality or safety: rank 1 is the largest asset in its cohort, not the least risky one. There is no rank across cohorts.

Every ranked asset has its own rank. Assets with equal capitalization are ordered by asset ID, ascending, so four assets of which two are equal are ranked 1, 2, 3, 4. The order between equal assets says nothing about size. An asset that cannot be ranked, for example because its circulating supply is missing, is listed without a rank and with the reason.

Circulating capitalization is circulating supply × observed price × the FX rate to USD when the price is quoted in another currency. It is computed in exact decimal arithmetic, with no floating point: supply, price and rate are multiplied without rounding. The result is rounded **once**, at the end, using **half-even** rounding, to **6 decimal places** of USD. Ranks compare those published values. A missing FX rate leaves the asset unranked with the reason `missing-fx`; a rate of 1 is never assumed. A stablecoin is valued at its observed price, not at par, so a depeg moves its rank. The arithmetic is set out in [section 7.7](#cap-arithmetic), and the prices and supplies that are used in [how capitalization is ranked](/methodology/capitalization/).

### 7.2 Peer groups {#peer-groups}

A peer group is a set of assets that meet one written definition, for example "native coin of its own chain, not bridged or wrapped". Comparisons are meant within a peer group. The peer groups in the demo data are synthetic and are not final definitions.

### 7.3 Sources {#sources}

Each rating lists the evidence behind it: the kind of source (a market feed, a chain read, an issuer filing or a reviewer note), when it was observed and when it was ingested. In the demo data every source is synthetic and is named "Demo …"; none is a real provider. The data sources in [section 4](#data-sources) feed the wallet score and the Protocol Safety Score, not these demo ratings.


### 7.4 Classification {#classification}

Each asset can carry more than one class: `nft_collection`, `receipt` (a claim on an asset held elsewhere, such as a wrapped or bridged token), `stablecoin`, `rwa` (a claim on an off-chain asset), `protocol_token` and `native_crypto`. An asset with no class assigned is `unclassified`; a class is never guessed from a name. When an asset carries several classes, one is primary, in this order: `nft_collection`, `receipt`, `stablecoin`, `rwa`, `protocol_token`, `native_crypto`.

Four control facets describe who can act on an asset: **issuer control** (who can mint or burn), **freeze** (whether any party can freeze or blacklist holders), **upgrade** (who can change the contract logic) and **custody** (who holds the backing assets or keys). Each facet is recorded with its source and observation time, and "unknown" is kept apart from "none". Vocabulary version 1.0.0.

### 7.5 Inclusion {#inclusion}

Which subjects are listed, ranked or eligible for a risk rating is set by the [inclusion policy](/methodology/inclusion-policy/) (version 1.0.0, effective 2026-12-01). Every criterion is a test on recorded evidence, such as a resolved identity, an assigned class, two independent sources, an attributable supply and data no older than 48 hours. A subject that fails one is listed as unranked or excluded, with the reason, and never silently dropped. Inclusion is not an endorsement.

### 7.6 Corrections {#corrections}

Anyone can report an error in the asset directory or in capitalization data under the [corrections policy](/methodology/corrections/). An accepted correction is appended to the record's history, never edited in place, and a published rank snapshot is restated rather than changed. The log of decided requests and the median handling time are published; the reporter's contact details are not.

### 7.7 Capitalization arithmetic {#cap-arithmetic}

Capitalization is circulating supply × observed market price (× an FX rate when the price is not in US dollars), computed exactly in decimal fixed point, with no floating-point step. The result is rounded once, at the end, to 6 decimal places of a US dollar, using half-even rounding. A value below one millionth of a dollar is shown as 0.000000 but keeps its exact value, so it is never treated as a zero. A missing input, a zero price or a missing FX rate produces a stated reason, never a number; there is no assumed 1:1 exchange rate and no assumed peg.

[How capitalization is ranked](/methodology/capitalization/) says which prices and supplies are used, when no figure is shown, and which assets are ranked first.

### 7.8 Counting each asset once {#counting-once}

The same value can appear as several tokens. A ranked cohort counts it once:

- Tokens an issuer mints natively on several chains are added together.
- A bridged token is not added when its original is locked on another chain. The amount locked must match the amount bridged; if it does not, or is not known, the asset is listed without a rank.
- A wrapped token, or a receipt for a deposit, is listed as a representation of the asset behind it and gets no rank of its own.
- None of this is assumed. It needs a recorded relationship with evidence; without it the asset is listed without a rank.

If the supply on any one chain is missing, no total is shown. Rules version 1.1.0; every published snapshot states the version it used.

</div>

