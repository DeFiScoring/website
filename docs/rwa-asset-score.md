# RWA Asset Risk Score — evidence rule

Model `rwa-asset-2` · owner: #121 · code: `assets/js/rwa-asset-score.js` · data: `assets/data/rwa-evidence.json`

**Status: draft rule. Risk research needs to review it before any evidence records are entered.**

## What changed from `rwa-asset-1`

The previous score ran without evidence, and four things were wrong with it:

- **A hard-coded leader.** An empty feed was scored against a fixed asset, which produced 720 · A- under a real issuer's name.
- **Issuer guessed from names.** The issuer was taken from substrings of protocol names. Any unrecognised issuer in an unrecognised category was treated as a tokenized treasury.
- **Points from proxies.** Oracle points came from issuer reputation, and redemption points came from the category.
- **Failed scans looked empty.** A wallet scan in which every read failed was reported as "no holdings".

## Factors

| Factor | Max | Scored from |
|---|---:|---|
| TVL & Liquidity | 130 | Reported TVL on the DeFiLlama protocol row (same ladder as before). Missing TVL → `unavailable`. |
| Issuer | 90 | The asset's own dated **issuer** evidence record. |
| NAV & Reserves | 80 | The asset's own dated **nav** evidence record. |
| Redemption Path | 90 | The asset's own dated **redemption** evidence record. |
| Custody | 80 | The asset's own dated **custody** evidence record. |
| Oracle Integrity | 80 | The asset's own dated **oracle** evidence record. |

Base 300; the maximum total is 850. Each evidence factor earns `max × rating`, where the rating is `strong` 1.0, `adequate` 0.6, `weak` 0.25 or `fail` 0.

Grades (A+ 800 · A 750 · A- 700 · B 650 · B- 600 · C 550 · C- 500 · D) and tiers (750 / 650 / 550, the registry's `tier_floors` for `rwa-asset-heuristic@browser-2026`) come from `assets/js/rwa-grade-bands.js`. Since #523 that one table serves this file, the report snapshot, the RWA chatbot and the seven dossier modules; none of them keeps a cut-off, and `test/browser-scorers.mjs` pins the table to the registry and to the pre-#523 table for every integer 300–850. Each page must load `rwa-grade-bands.js` before any grading module.

## Evidence rule

1. **A factor counts only with its own record.** The record must have a `rating`, an `as_of` date (ISO) and a `source` reference. A factor with no record, or with an incomplete one, is `insufficient` and earns **no points**. No factor borrows from another: issuer reputation never awards oracle points, and category never awards redemption points.
2. **Future dates don't count.** A record dated in the future is `insufficient`.
3. **Expired reviews are `stale`.** A record whose `review_by` date has passed, or whose `as_of` is older than `max_age_days` (default 365), is `stale`. It is shown and flagged, but it is not counted.
4. **The overall score needs all six factors observed.** Only then are the score, grade and tier published.
   - If some factors are observed, the status is `partial`: each factor is shown individually and the score is withheld.
   - If none are observed, the status is `insufficient`.
   - In both cases the missing evidence is listed with its reason. Reason codes: `no_evidence`, `evidence_incomplete`, `evidence_future_dated`, `review_expired`, `tvl_missing`. The overall `reason` is `no_evidence_record`, `evidence_stale` or `evidence_incomplete`.
5. **The issuer is never assumed.** The headline asset is chosen in this order:
   1. The first tracked token in the wallet the page describes (see "Which wallet"), largest value first. Its issuer comes from the token registry, keyed by contract address, and its evidence is matched by token address.
   2. Otherwise, the first feed row, in TVL order, that has an evidence record (matched by DeFiLlama slug). Its issuer comes from that record.
   3. Otherwise, `activeIssuer` is `null` and no score is shown. Downstream modules receive `defi:rwa:issuer` with `issuer: null`.

## Feed and table

- **Feed status.**
  - An empty successful feed renders "No RWA protocols returned" (`observed_zero`).
  - An HTTP error or a malformed body leaves the market card and the protocol table out and says so in their place (`unavailable`). The wallet and the records are shown all the same.
- **Ordering.** Rows are ordered by reported TVL, descending. Rows with unknown TVL go last. The heading states this.
- **Missing TVL.** It displays as "unavailable", never `$0.00`. It is excluded from the total, and the excluded count is shown.
- **Ratings.** The score column appears once at least one evidence record is usable. A row without a record then shows "not scored", a row with incomplete evidence "partial evidence".

## Which wallet

`DefiWallet.pageWallet()` in `assets/js/wallet-connect.js` gives every page the same answer: `{ status, wallet, signedIn }`.

| Status | When | What this page shows |
|---|---|---|
| `checking` | The session check has not answered | "Checking whether you are signed in" in the wallet card, next to the market data. Never the sample portfolio of the exposure page |
| `wallet` | Signed in: the linked wallet chosen in the account bar, else the primary one. Signed out: a browser wallet connected during this visit | The tracked tokens of that wallet |
| `none-linked` | Signed in, no wallet linked | "Link a wallet" |
| `unreadable` | The session or the linked wallets could not be read, or the session check gave no answer within 10 seconds | "We could not check your account", with a way to try again |
| `signed-out` | Not signed in, no browser wallet connected | "Sign in" |

`DefiWallet.onPageWallet(cb)` calls `cb` with that answer now and whenever it changes. A session answer that arrives after the answer to a later check is dropped. `test/page-wallet.mjs` pins the table. The RWA exposure page, the RWA export and the community votes use the same answer.

## Wallet scan

Holdings come from `GET /api/portfolio` for that wallet, in USD and only for the chains of the tracked tokens. A position counts when its chain **and** contract are in the tracked list, never by its symbol. The browser wallet is asked (`balanceOf` for each tracked token) only when that answer is missing or incomplete.

`DefiRWAScore.walletScan = { status, wallet, rows, as_of, source, reason, failed_calls, unread_chains, coverage }`

| Status | When | Reason |
|---|---|---|
| `unavailable` | There is no wallet to read | `no_wallet_connected`, `no_linked_wallet`, `account_unreadable` |
| `unavailable` | The scan did not answer, and no browser wallet could replace it | `portfolio_unreachable`, `portfolio_http_<status>`, `portfolio_malformed`, `rate_limited` (429), `chains_unread`; with a browser wallet `all_calls_failed` or `wrong_network` |
| `partial` | Some chains could not be read | `some_chains_unread`, with their names in `unread_chains` |
| `partial` | The token list of a chain may have been shortened: 100 tokens, or the reader that only sees recently moved ones (`token_list: "recent_only"` on the chain row, also when it found no token) | `token_list_cut` |
| `partial` | The browser wallet answered some of the reads | `some_calls_failed`, with `failed_calls` set |
| `observed_zero` | Everything was read and no tracked token is held | `no_rwa_holdings` |
| `observed` | Everything was read and at least one tracked token is held | — |

A row carries the amount and its USD value. Without a price it is `unpriced` with `value_usd: null`; it is listed and never counted as 0. A row read through the browser wallet has the raw balance only and is always `unpriced`.

The reasons are for the console and the report. The page says the same in a sentence with a next step (`walletState()`), through the shared block of `docs/state-vocabulary.md`.

**Events.** `defi:rwa:wallet-scan` (`{ wallet, scan }`) as soon as the wallet has answered, which is what the exposure page waits for. `defi:rwa:issuer` when the page is complete.

The six research pages follow `defi:rwa:issuer` until the reader picks an issuer. Then an answer that arrives later does not replace it, until the reader takes the choice back or the page is about another wallet. `mount()` in `assets/js/rwa-research-record.js` holds this rule for all six, with the card for a part that failed.

**Refresh**, "Try again" and Scan in the account bar read the wallet, the feed and the records again past the browser's cache. A request to draw that arrives during a run is carried out after it. Another wallet does not wait: its run starts at once, and what the run before it still brings is dropped. The market data is drawn as soon as the feed and the records have answered, and the wallet card follows. A session check that does not answer is given up after 10 seconds.

## Report publication (#120)

`assetRisk` is published as one of two results:

- `observed`, with the score as its value.
- `insufficient`, with value `null`. The reason is the withheld reason, or `no_asset_selected`.

Holdings are published, with the wallet they belong to, only when there is a wallet to read.

## Interim state

`rwa-evidence.json` ships with **no records**. Until risk research enters dated, sourced ones the page says once that no asset has a dated research record yet, lists the tracked tokens, and shows no score, no breakdown and no score column. The provenance banner then reads "No dated record published". This is intended. Do not restore the default issuer to fill the page.

The portfolio risk score on `/dashboard/portfolio-rwa-exposure/` follows the same rule: the issuer profiles it averages have neither a review date nor a source, so a wallet gets its total, its classes and its concentration, and the score is withheld. Only the sample shown to signed-out visitors is scored, and every card of it is marked as invented.
