# Source decision matrix (#195)

Prepared 2026-12-27 for the designated owner. **This file decides nothing.** All ten rows of [`source-licences.json`](source-licences.json) stay `under_review`, and every answer there stays `not_read`.

## How far this evidence goes

The network rules of this workspace block the providers' sites, so **no terms page was opened**. The text below comes from excerpts that a search index showed on 2026-12-27. An excerpt can be old, cut short or taken out of context. It helps to choose what to read first. It is not evidence for a grant.

| Mark | Meaning |
|---|---|
| Allows, Limits, Forbids | What an excerpt says. To be confirmed on the page |
| – | No excerpt answered it. Treat as not permitted |

## Sources in use today

| Source (licence id) | Display | Storage | Derived scores and ranks | Export and API | Model training | Attribution | After the end |
|---|---|---|---|---|---|---|---|
| CoinGecko (`lic-coingecko-public-api`) | – | Limits: refresh within 24 hours. Paid plans may cache while active | – | Limits: redistribution needs a custom Enterprise licence | – | Requires "Powered by CoinGecko" | Allows keeping dated reports |
| DefiLlama (`lic-defillama-api`, `lic-defillama-coins`) | Limits: the terms name personal, non-commercial use | – | – | Forbids republishing without written consent. A commercial licence is offered | – | Requests it | – |
| Etherscan (`lic-etherscan-family`) | Limits: within a broader product, on Advanced plans or higher | Limits: no bulk copy, mirror or archive | – | Forbids raw redistribution | **Forbids without written permission** | Requires "Powered by Etherscan.io APIs" | – |
| Alchemy (`lic-alchemy-nft`) | Limits: only inside a product that adds its own function | – | Forbids "derivative works" | Forbids resale and redistribution | – | – | – |
| Moralis (`lic-moralis`) | Limits: not to be made available to third parties | – | – | Limits: no sublicence | – | – | Client data is deleted |
| Reservoir (`lic-reservoir`) | **News reports say the NFT API closed in October 2025.** Nothing to license | | | | | | |
| PublicNode (`lic-public-rpc`) | Limits: the site terms name personal use. The RPC pages say production use is allowed | – | – | – | – | – | – |
| Snapshot (`lic-snapshot-hub`) | – | – | – | – | – | – | – |
| Sanctions list (`lic-sanctions-feed`) | Not displayed | – | Screening only | Not exported | Not used | – | – |

Two entries contradict themselves, so the written terms decide: DefiLlama (its documentation calls the data open and free) and PublicNode.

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
| 1 | Allow the terms pages to be read from this workspace, or have a person read them | Every row. Nothing can become `active` before |
| 2 | Which channels matter first: pages only, or also export and the public API | The API is the costly one: most excerpts forbid or restrict redistribution |
| 3 | Primary price source and plan; an independent second one | #169, #170, #183 |
| 4 | An attributable supply source. None is fetched today | Every capitalization |
| 5 | What happens to stored history when a contract ends | #245, #744 |
| 6 | Remove the Reservoir tier once its closure is confirmed | One dead request less per wallet |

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
