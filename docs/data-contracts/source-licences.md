# Source licences: requirements, candidates, current use and register (#195)

Status: **decision pending (designated owner)**. Prepared by S15 on 2026-12-14 at `df2de95`. **The terms of the sources in use were read on 2026-12-29:** [quotes, links and dates](licence-terms-read-2026-12-29.md). They supersede "not read" in section 3. The candidates in section 2 were read on the same day: [quotes, links and dates](licence-terms-read-2026-12-29-candidates.md).
Nothing is purchased, signed or switched on by this file. No row says what a provider's terms allow unless those terms were read and dated here.

Machine-readable register: [`source-licences.json`](source-licences.json). Check: `worker/lib/licence-register.js`. Tests: `test/licence-register.mjs`.

What search excerpts say about each source, the decisions they ask for, and which blocked issues can go on without them: [source-decision-matrix.md](source-decision-matrix.md). Excerpts are not terms that were read, so no answer below changes.

## 1. Requirements sheet

Rights needed for the M1 first-25 slice (#111), and later for the top 100.

| # | Requirement | Needed for | Notes |
|---|---|---|---|
| R1 | Spot price, USD, for the first 25 fungibles (then 100) | rank, capitalization (#111, #169) | Exact decimal strings, with an as-of time per observation (#160) |
| R2 | Circulating supply that can be attributed independently, per asset | capitalization = price × supply | **No supply source is fetched today.** The only capitalization read is the aggregator's own `mcap` on a protocol record |
| R3 | History depth | replay, walk-forward, restatement (#165, #245) | To be set after the baseline measurement (#203). Not assumed here |
| R4 | Update cadence | freshness budgets (#146) | Must cover `price_observation` in `worker/lib/freshness.js` |
| R5 | Public display on web pages | research pages, landing | Channel `page` |
| R6 | Cache, and store raw responses | evidence store (#196), PIT archive (#245) | Raw vendor bytes are never committed to the public repository (`licence-classes.md`) |
| R7 | Derive scores and ranks, and publish them | rank snapshots, ratings | Derived data rights must be stated separately from raw-data rights |
| R8 | Export (CSV/JSON/PDF) | signed-out evidence export (#222) | Channel `export` |
| R9 | Serve through the public API and paid API keys | `/api/v1`, `worker/lib/api-keys.js` | Channel `api`: redistribution to customers' products |
| R10 | Attribution wording | every channel above | Text stored per licence; shown wherever the field is shown |
| R11 | Effect of termination on stored history | archive, replay | Delete, keep for audit, or keep with no publication |

## 2. Candidate comparison (primary and independent corroborating)

**Read on 2026-12-29, through a browser assistant.** Before that, on 2026-12-14, S15 tried the official terms pages listed below. This session's network policy blocks every one of those hosts (`ENOTFOUND` at the proxy), so no page was read. Under the #195 acceptance rule ("no row asserts terms that were not read"), every cell stayed **not read** until then. The candidates are named only so the reading can be done. None is pre-selected.

| Candidate | Role considered | Terms page to read | Date read | Permits R5–R11? | Open questions for the vendor |
|---|---|---|---|---|---|
| CoinGecko (keyless + paid API) | primary price; current | coingecko.com/en/api_terms; coingecko.com/en/methodology | 2026-12-29 | No, not all. [sources in use](licence-terms-read-2026-12-29.md) | Does the keyless tier allow commercial use? Which plan allows API redistribution (R9) and stored history (R6, R11)? |
| CoinMarketCap API | primary price + supply | coinmarketcap.com/api/terms/ | 2026-12-29 | No, not all. [candidates](licence-terms-read-2026-12-29-candidates.md) | Supply methodology; redistribution plan; attribution |
| Kaiko | primary (institutional) | kaiko.com legal pages | 2026-12-29 | Only by contract. [candidates](licence-terms-read-2026-12-29-candidates.md) | Derived-data rights; export rights |
| Coin Metrics | corroborating supply/price | coinmetrics.io/terms-of-use/ | 2026-12-29 | Community: no. Paid: terms not public. [candidates](licence-terms-read-2026-12-29-candidates.md) | Whether Community data carries a licence that excludes commercial use |
| Chainlink data feeds (on-chain) | corroborating price, separate lineage | docs.chain.link/data-feeds; chain.link/terms | 2026-12-29 | Not settled; terms page empty. [candidates](licence-terms-read-2026-12-29-candidates.md) | Terms for reading feeds off-chain and republishing them |
| Pyth (on-chain) | corroborating price, separate lineage | pyth.network terms / data licence | 2026-12-29 | No, not all. [candidates](licence-terms-read-2026-12-29-candidates.md) | Whether redistribution of published prices is permitted |
| DefiLlama (TVL, coins) | current TVL; current price fallback | defillama.com/terms; docs.llama.fi | 2026-12-29 | Not without permission. [sources in use](licence-terms-read-2026-12-29.md) | Licence of the API data. Does the coins endpoint carry upstream vendor terms? |

Independence (#194): the current price fallback (`coins.llama.fi`) is requested **by the primary's own identifiers** (`coingecko:<id>`, `worker/lib/prices.js`). The register records `coingecko` among its upstreams, so `independence()` reports the pair as **not independent**. A corroborating source must have a lineage with no shared upstream. Of the candidates above, only an on-chain oracle could meet that, and only once its own upstream exchanges are documented.

To complete this section, the providers answer the questions prepared in the two files.

## 3. Current-use review (every upstream the code calls today)

Sourced from the code at `df2de95` (`grep` over `worker/` for upstream hosts). "Applicable terms" stays **not read** for the reason given in §2. The outcome column is the handling proposed while terms are unknown. It follows the S10 prerequisites row `market-data-licence`: "Only sources whose current terms permit the use are published; anything else is withheld as not licensed".

| Licence id | Upstream / endpoint | Used for | Published today on | Applicable terms | Proposed handling until decided |
|---|---|---|---|---|---|
| `lic-coingecko-public-api` | api.coingecko.com (keyless), pro-api (optional key) | price, FX, token price | pages, exports, legacy API, wallet score inputs | not read | **Owner decision.** Either confirm the tier permits current display and API use, or withhold price fields from export and API |
| `lic-defillama-coins` | coins.llama.fi (keyless) | price fallback | same as above when primary fails | not read | Same as primary. Never presented as corroboration (shares an upstream) |
| `lic-defillama-api` | api.llama.fi (keyless) | protocol TVL, `mcap` | dashboard, protocol score, `/api` | not read | Attribute ("TVL from DefiLlama" is already shown); confirm API redistribution |
| `lic-moralis` | deep-index.moralis.io (key) | NFT/token balances | wallet views | not read | As above |
| `lic-reservoir` | api*.reservoir.tools (keyless) | NFT holdings, floor | wallet NFT view | not read; current availability of the service also unverified | Confirm the service is still offered; if not, remove the tier (owner: S04/S06 domain) |
| `lic-etherscan-family` | Etherscan and chain explorers (key) | wallet history, contract metadata | wallet score inputs, approvals | not read | Inputs only. Raw responses are not republished |
| `lic-public-rpc` | publicnode and chain RPC | chain state | inputs | public chain data; endpoint terms not read | Inputs only |
| `lic-snapshot-hub` | hub.snapshot.org (keyless) | governance votes | wallet score inputs | not read | Inputs only |
| `lic-sanctions-feed` | operator-configured list | screening | never published as a field | not read | Screening only |

## 4. Register and enforcement

- Register: `source-licences.json`, schema `source-licences/1`. It has licence id, source, endpoints, scope of use, redistribution class (`none`, `display_only`, `display_and_export`, `api`), attribution, effective and expiry dates, upstream lineage, `decision_ref` and reviewer. The document references are stored privately and never appear here.
- Each row also has `terms`: the links read, the date (`read_on`) and one answer per use besides showing the value. Code: `worker/lib/source-rights.js`.

  | Right | Use | Requirement | Asked by |
  |---|---|---|---|
  | `derive` | compute and publish scores, ranks, capitalizations | R7 | publication gate, source eligibility |
  | `store_raw` | keep the response bytes | R6 | the ingestion gate, before any request to a live source |
  | `keep_after_end` | keep what was stored once the licence has ended | R11 | nothing yet; reported by source eligibility |
  | `model_training` | fit or calibrate a model on the data | not in §1 | nothing yet; reported by source eligibility |

  Answers are `not_read`, `unclear`, `refused` and `permitted`. A missing answer is `not_read`, and only `permitted` permits. Any answer but `not_read` needs a link and a date. An answer is not a grant: the row must also be `active`, which needs the owner's decision. Seven of the nine rows have answers since 2026-12-29, all `unclear` or `refused`. None is `permitted`.
- States: proposed, under_review, active, expiring (30 days before expiry), expired, terminated, rejected (needs a `decision_ref`). [source-eligibility.md](source-eligibility.md) turns them into one answer per source. **A row can be `active` only with an owner `decision_ref` and an effective date.** `registerProblems()` refuses anything else, so a grant cannot be invented in code.
- Publish-time check (`worker/lib/licence-register.js`): `fieldDecision` / `derivedDecision` / `applyLicences` return `permitted`, `permitted_with_attribution` or `withheld` with a reason. The same function serves `page`, `export` and `api`, so a field is withheld the same way on every channel. `withheldFieldsFor()` produces the `withheldFields` set that `/api/v1` already accepts (`worker/handlers/v1/assets.js`).
- Fixtures (`test/licence-register.mjs`): the four #195 cases (display-only vs API, expired licence withheld everywhere, shared upstream not independent), plus fail-closed edges. **45/45 pass.** The suite line in `test/run.mjs` is handed to S03, which owns the suite list.
- M1 field map (`m1_fields`): `circulating_supply` maps to **no licence**, because no attributable supply source is fetched, so it and anything derived from it are withheld.

**Not wired into live handlers.** Every current row is `under_review`, so wiring the check today would withhold all market data. Wiring is the owner's #195 decision: either "select primary and corroborating sources", or "defer; M1 publishes only fields permitted today". The second still needs §3 terms read before it can say what *is* permitted today.

## 5. Owner decision card

| Field | Value |
|---|---|
| Decision needed | Select primary + corroborating sources, **or** "defer; M1 publishes only fields permitted today" |
| Evidence attached | §1 requirements, §3 current-use rows, register + check + fixtures |
| Evidence missing | Answers from the providers; the terms of Chainlink and of the paid Coin Metrics products; a supply source |
| Who | Designated owner (decision); data engineer (wiring after decision) |
| Next executable step | Ask the providers the prepared questions. Then the owner records the decision with a date in `decision_ref` |
| Not to do | Mark any row `active` without that record; publish prices or supply under assumed terms |
