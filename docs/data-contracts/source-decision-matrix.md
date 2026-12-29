# Source decision matrix (#195)

Prepared 2026-12-27 for the designated owner, updated 2026-12-29. **This file decides nothing.** All nine rows of [`source-licences.json`](source-licences.json) stay `under_review`.

## How far this evidence goes

- **Sources in use:** their terms pages were read on 2026-12-29. Quotes, links and dates: [licence-terms-read-2026-12-29.md](licence-terms-read-2026-12-29.md).
- **Candidates:** not read yet. The text below comes from excerpts that a search index showed on 2026-12-27. An excerpt can be old, cut short or taken out of context.

## Sources in use today

| Source (licence id) | What the terms ask for before commercial use | What stays open |
|---|---|---|
| CoinGecko (`lic-coingecko-public-api`) | A paid plan, the credit, a refresh within 24 hours, deletion of all data at the end. A separate agreement for our API | Scores and ranks, history, exports |
| DefiLlama (`lic-defillama-api`, `lic-defillama-coins`) | Written permission or a data licence, also for display | Everything else, and whose terms cover its prices |
| Etherscan (`lic-etherscan-family`) | The Advanced plan or higher, the credit, no bulk export, no model training, deletion at the end | Whether a public score is covered |
| Moralis (`lic-moralis`) | Nothing found that allows publication | Display, scores, storage |
| PublicNode (`lic-public-rpc`) | Nothing for display in our own pages. Consent to resell access | Exports, scores |
| Snapshot (`lic-snapshot-hub`) | Permission: the terms name personal use | Whether votes may feed a score |
| Sanctions list (`lic-sanctions-feed`) | Nothing for the OFAC lists: public domain | Any other list that is configured |
| Reservoir (`lic-reservoir`) | **Closed on 15 October 2025.** Nothing to license | |

**One conflict with our own design:** CoinGecko and Etherscan ask for deletion at the end. The archive (#245) and replay keep history. With these sources it needs a written exception, or an archive that can delete one source.

## Candidates

| Source | What the excerpts say | Fits which need |
|---|---|---|
| CoinMarketCap | Commercial plans allow use inside a product, not redistribution as a data service. Fixed attribution text. Personal terms require deletion at the end | Price and supply for pages. Not the public API |
| Kaiko | Rights follow each contract and exchange licence | Everything, by negotiation |
| Coin Metrics Community | CC BY-NC: no commercial use | Research only, if that is confirmed |
| Pyth | Free plan: no redistribution. Paid plans: display, then limited redistribution | Corroborating price |
| Chainlink data feeds | No terms for reading a feed were found | Corroborating price |
| OpenSea | No commercial use without permission. Removed data must be deleted within 24 hours | NFT sales, by permission |
| ECB reference rates | Free reuse when the figures are unchanged and the ECB is named | **Currency conversion. The least restricted source found** |

No candidate was found for depth at a venue or for traded volume. #512 needs both for two of its checks.

## What the owner decides

| # | Decision | What it opens |
|---|---|---|
| 1 | Which providers to ask, with the [questions](licence-terms-read-2026-12-29.md#questions-for-the-providers) prepared | Every row. The terms alone settle none of the market data sources |
| 2 | Which channels matter first: pages only, or also export and the public API | The API is the costly one: most excerpts forbid or restrict redistribution |
| 3 | Primary price source and plan; an independent second one | #169, #170, #183 |
| 4 | An attributable supply source. None is fetched today | Every capitalization |
| 5 | What happens to stored history when a contract ends | #245, #744 |
| 6 | Remove the Reservoir tier. Its closure is confirmed | One dead request less per wallet |

Until then every field that depends on these sources is withheld where the licence check applies.

## The 37 issues labelled `blocked: licence`

**No source is authorised today**, so no issue can use a real provider's figures. Most of the work does not need them.

### 15 can meet their criteria with synthetic data

A real figure stays withheld. Other needs remain, and the third column names the main one.

| Issue | What can be finished | Also needs |
|---|---|---|
| #744 | Permission table for every output, source exit | Independent check |
| #747 | Admission rules and packets | A migration slot |
| #512 | Quality flags and return series | Owner's word on plain price lists |
| #513 | Attribution contract, concentration library | A migration slot |
| #248 | Walk-forward harness | – |
| #249 | Outcome definitions and labels | Two human reviewers |
| #509, #511, #520 | Specification and reference case | Review by a risk researcher |
| #515 | Reserve ladder and run template | Dated evidence for any real ladder |
| #516 | Entry conditions table | – |
| #189, #190, #191, #192 | Class cards and fixtures | Readiness gate, human review |

### 16 can be built, but one criterion needs real data

| Issue | The criterion that waits |
|---|---|
| #161 | A recorded class for each source in a public response |
| #167 | Cap-weighted coverage against a named reference. `not-available` is allowed |
| #169, #170 | 25 and 100 published rows with dated price and supply |
| #171, #172 | Cohorts of real assets and collections |
| #182 | A licence record for each collector's source |
| #187 | Coverage table from a dated capitalization snapshot |
| #188 | Each protocol token of the first 25, rated or withheld |
| #222 | Export of the current published snapshot |
| #245 | Archive records behind a published snapshot |
| #251 | Baselines beside each class model's report |
| #252 | A coverage row for each published snapshot |
| #253 | A terms review for each compared product |
| #792, #826 | Real alert timing; the real Curve and reserve-news records |

### 6 wait for the decision itself

#195 is the decision. #183 publishes the first real snapshot. #111, #113, #114 and #118 are parents and close after their children.

**The label is broader than the block.** Removing it from the first 15 would show what can be worked on. That is the owner's or coordinator's call.
