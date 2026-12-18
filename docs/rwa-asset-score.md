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
   1. The first tracked token held by the connected wallet. Its issuer comes from the token registry, keyed by contract address, and its evidence is matched by token address.
   2. Otherwise, the first feed row, in TVL order, that has an evidence record (matched by DeFiLlama slug). Its issuer comes from that record.
   3. Otherwise, `activeIssuer` is `null` and no score is shown. Downstream modules receive `defi:rwa:issuer` with `issuer: null`.

## Feed and table

- **Feed status.**
  - An empty successful feed renders "No RWA protocols returned" (`observed_zero`).
  - An HTTP error or a malformed body renders the error card (`unavailable`).
- **Ordering.** Rows are ordered by reported TVL, descending. Rows with unknown TVL go last. The heading states this.
- **Missing TVL.** It displays as "unavailable", never `$0.00`. It is excluded from the total, and the excluded count is shown.
- **Ratings.** A row without an evidence record shows "not rated". A row with incomplete evidence shows "partial evidence".

## Wallet scan

`DefiRWAScore.walletScan = { status, rows, as_of, source, reason, failed_calls }`

| Status | When | Reason |
|---|---|---|
| `unavailable` | No wallet connected | `no_wallet_connected` |
| `unavailable` | No provider | `no_provider` |
| `unavailable` | Every read failed | `all_calls_failed` |
| `partial` | Some reads failed | `some_calls_failed`, with `failed_calls` set |
| `observed_zero` | Every read answered and nothing is held | — |
| `observed` | Every read answered and at least one tracked token is held | — |

Rows carry the raw balance only. They are `unpriced` with `value_usd: null`, because a raw balance is not a dollar value.

## Report publication (#120)

`assetRisk` is published as one of two results:

- `observed`, with the score as its value.
- `insufficient`, with value `null`. The reason is the withheld reason, or `no_asset_selected`.

Holdings are published only when a wallet is connected.

## Interim state

`rwa-evidence.json` ships with **no records**, so every asset shows "not rated" until risk research enters dated, sourced records. This is intended. Do not restore the default issuer to fill the page.
