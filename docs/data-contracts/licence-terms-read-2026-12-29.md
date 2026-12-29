# Licence terms read on 2026-12-29: sources in use (#195)

**Research evidence. It activates nothing and is not a legal opinion.** Every row of [`source-licences.json`](source-licences.json) stays `under_review`.

**Who read it:** a browser assistant opened the official pages for the designated owner. No account was made, no terms were accepted and no provider was asked. The session that wrote this file could not open the pages itself, so the quotes are as reported. A person should confirm a quote on its page before a decision rests on it.

**Marks:** *Permitted*, *Limited* and *Forbidden* rest on a quote. *Unclear*: the text does not settle it. *Silent*: the text does not mention it. Neither is a permission.

## Overview

| Source | Display | Storage | Derived scores | Export | Our API | Model training | Credit | After the end |
|---|---|---|---|---|---|---|---|---|
| CoinGecko | Limited: paid plan | Limited: refresh within 24 h | Limited | Unclear | Forbidden under standard terms | Unclear | Required | Limited: delete all data |
| DefiLlama | Forbidden without permission | Limited | Limited | Forbidden without permission | Forbidden without permission | Unclear | Keep notices | Limited |
| Etherscan | Limited: Advanced plan or higher | Limited | Limited | Forbidden in bulk | Forbidden | Forbidden without approval | Required | Limited: destroy content |
| Moralis | Unclear | Limited | Unclear | Silent | Limited | Silent | Silent | Limited |
| Alchemy, no longer used | Unclear | Silent | Unclear | Unclear | Limited | Silent | Keep notices | Limited |
| PublicNode | Permitted | Silent | Unclear | Unclear | Limited | Silent | Silent | Limited |
| Snapshot | Forbidden for commercial use | Silent | Unclear | Unclear | Unclear | Silent | Keep notices | Silent |
| Reservoir | Closed on 15 October 2025. No licence for past data was found | | | | | | | |
| OFAC lists | Permitted | Permitted | Permitted | Permitted | Permitted | Permitted | None | Permitted |

## CoinGecko

Pages: [API terms](https://www.coingecko.com/en/api_terms) (5 September 2025), [website terms](https://www.coingecko.com/en/terms) (12 August 2025), [API pricing](https://www.coingecko.com/en/api/pricing), [attribution guide](https://brand.coingecko.com/resources/attribution-guide) and [keyless API](https://docs.coingecko.com/docs/keyless-public-api) (no dates).

- **Display:** the paid Basic, Analyst, Lite, Pro and Pro+ plans cover commercial integration (pricing FAQ, "Commercial use"). The website itself is "not for any commercial purpose" (website terms 4.4).
- **Storage:** "refresh the cache at least every 24 hours" (6.1). No period for history is granted.
- **Derived:** the prohibition covers "derive from", except as expressly permitted (6.2). Publishing an independent score is not addressed.
- **Export:** not expressly licensed. The pricing FAQ points to custom licensing for redistribution.
- **API:** no right to "re-distribute or syndicate access" without a separate agreement (4.1.6).
- **Credit:** "Powered by Coingecko", prominent, at least font size 10 (4.3). The pricing FAQ asks for "Data provided by Coingecko" with a link to its API page. The two wordings differ.
- **After the end:** "permanently delete all Data" (6.1.4, 10.4). Whether results made from it may stay is not stated.
- **Plan:** the Demo plan shows no commercial licence. The keyless API is not recommended for production.

## DefiLlama

Pages: [terms](https://defillama.com/terms) (24 June 2025), [documentation](https://docs.llama.fi/), [token pricing](https://docs.llama.fi/list-your-project/how-to-request-token-pricing), [API documentation](https://api-docs.defillama.com/), [plans](https://defillama.com/subscription) (no dates).

- **Display, export:** a personal, non-commercial licence (7). It forbids to "republish the data in any form without permission" (8.7).
- **Storage:** no right to "modify or copy the materials" (8.1). No period is given.
- **Derived:** "competitive purposes" are restricted, and commercial use needs consent (8.5).
- **API:** no right to "resell access to the data" (8.6).
- **Credit:** existing notices stay (8.3). No wording is given.
- **After the end:** subscriber licences cease (4.7.3). Deletion is not mentioned.
- **Plan:** Free, Pro and API access give no redistribution. Enterprise offers "Institutional and commercial data licensing" under a contract.
- **Where prices come from:** "Almost all tokens are priced using CoinGecko's API." The guide also names CoinMarketCap, exchanges and oracles. The response does not name the origin per price. This confirms the register: the fallback price is **not independent** of CoinGecko.

## Etherscan

Pages: [API terms](https://etherscan.io/apiterms) (1 October 2026), [website terms](https://etherscan.io/terms) (13 August 2026), [documentation](https://docs.etherscan.io/introduction) (no date).

- **Display:** inside a wider application, on the Advanced plan or higher. Free, Lite and Standard are for personal use and research.
- **Storage:** no right to "archive our datasets" in bulk. No period in days was found.
- **Derived:** "results derived from them" may be shown in the application. Fitting or calibrating a model needs a separate licence.
- **Export:** no "downloadable dataset or bulk export".
- **API:** no "API proxy, gateway, relay".
- **Training:** no right to "train, pre-train, fine-tune" without approval. Evaluating and calibrating a model are named too.
- **Credit:** "Powered by Etherscan.io APIs" with a link, also on results made from the data.
- **After the end:** "destroy any API Content".

## Moralis

Pages: [terms](https://moralis.com/terms/) (version 1.4, August 2026), [pricing](https://moralis.com/pricing/) (no date).

- **Display, derived:** sections 2.3 to 2.6 cover the client's own application and liability. They give no licence to publish the data.
- **Storage:** the Data Feeds product puts data "in your own database". For the Data API nothing is said.
- **API:** no right to "provide, permit or utilise the Services for use by a third party" (1.1).
- **After the end:** the service right ends (13.5). Data already held is not mentioned.
- **Plan:** a trial, and paid plans. No free plan and no public resale right is shown.

## Alchemy (no longer used)

The product stopped using it on 27 December and it has no register row. Kept in case it returns.

Pages: [terms](https://legal.alchemy.com/) (the page selector says effective 12 November 2026, the text says last updated 27 June 2025), [pricing](https://www.alchemy.com/pricing) (no date).

- **Display:** use is "solely for your internal business purposes" (2.1).
- **Derived:** derivative services and competitive use are restricted (2.2). Scores are not addressed.
- **API:** no right to "sell, resell, rent or lease use of the Services" (2.2).
- **After the end:** "return or destroy" confidential information (11.6). Chain and NFT data are not mentioned.
- **NFT data:** no grant for media or metadata. Third-party licences are the user's task (2.4).

## PublicNode

Pages: [home](https://www.publicnode.com/), [terms](https://www.publicnode.com/terms), and its operator's [home](https://www.allnodes.com/) and [terms](https://www.allnodes.com/terms) (no dates).

- **Display:** chain data from an endpoint may be used, "including displaying it to your users".
- **Production:** keyless access is offered "for development and production purposes", with a rate limit.
- **API:** reselling the access itself, "such as an RPC or data API service", needs written consent.
- **After the end:** access may be withdrawn. No deletion rule was found.
- The operator's general terms name personal use (3.C). PublicNode's own terms exclude chain responses from that restricted content.

## Snapshot

Pages: [terms](https://snapshot.box/#/terms-of-use) (4 March 2025), [documentation](https://docs.snapshot.box/), [API](https://docs.snapshot.box/tools/api), [API keys](https://docs.snapshot.box/tools/api/api-keys) (no dates).

- **Display:** "your own personal use" (1(d)). The terms cover the APIs too.
- **Storage:** votes and proposals are "permanently and publicly stored" on IPFS (6). That is a fact about storage and gives no reuse right.
- **Credit:** existing notices stay (11).
- **Plan:** 100 requests a minute without a key, 200,000 a month with one. These are limits, not a licence. The MIT licence covers the source code only.
- The documentation describes integrations into other applications, which does not fit "personal use". Only Snapshot can settle it.

## Reservoir

- [Official notice of 15 April 2025](https://x.com/reservoir0x/status/1912207186941313091): "we've decided to sunset Reservoir NFT, the API, and associated services on October 15th, 2025."
- The old documentation address now leads to another product. No live endpoint was tested.

## OFAC lists

Pages: [list service](https://ofac.treasury.gov/sanctions-list-service), [other lists](https://ofac.treasury.gov/other-ofac-sanctions-lists/), [FAQ 88](https://ofac.treasury.gov/faqs/88), [FAQ 287](https://ofac.treasury.gov/faqs/287), and the official data records for the [SDN list](https://catalog.data.gov/dataset/specially-designated-nationals-sdn-list-advanced-xml-file-standard) (18 December 2026) and the [consolidated list](https://catalog.data.gov/dataset/non-sdn-consolidated-list-advanced-xml-file-standard) (19 October 2026).

- "This data is in the public domain and may be used without restriction." The licence is [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/legalcode.en).
- The manual search tool "should not be utilized by automated systems" that search continually (FAQ 287). Use the files or the list service.
- CC0 does not waive the privacy rights of the people named.

## Answers in the register

The register has four rights and four answers. *Limited* becomes `unclear` unless the limit rules the use out. *Silent* becomes `unclear`.

| Row | `derive` | `store_raw` | `keep_after_end` | `model_training` |
|---|---|---|---|---|
| `lic-coingecko-public-api` | unclear | unclear | **refused** | unclear |
| `lic-defillama-api`, `lic-defillama-coins` | unclear | unclear | unclear | unclear |
| `lic-etherscan-family` | unclear | unclear | **refused** | **refused** |
| `lic-moralis`, `lic-public-rpc`, `lic-snapshot-hub` | unclear | unclear | unclear | unclear |
| `lic-reservoir` | not_read | not_read | not_read | not_read |
| `lic-sanctions-feed` | not_read | not_read | not_read | not_read |

- **No answer is `permitted`.**
- `lic-reservoir`: no terms were found.
- `lic-sanctions-feed` covers any list that the operator configures. The OFAC terms do not speak for another list. An OFAC row of its own could carry them.
- `lic-etherscan-family` also names other chain explorers. Their terms were not read.

## Questions for the providers

Only the owner contacts a provider.

1. **CoinGecko:** may we publish scores and ranks from which a price cannot be recovered? May those, and dated snapshots, stay after the plan ends? What do export and our own API cost? Which credit wording holds?
2. **DefiLlama:** what does a commercial data licence cover: display, scores, export, API, history? Do CoinGecko's terms apply to the prices?
3. **Etherscan:** does the plan in use cover a public score made from wallet history? Is setting score thresholds "calibrating"?
4. **Snapshot:** may a commercial site use votes through the API as an input to a score?
5. **Moralis:** may results be shown to the public and stored, and for how long?
6. **PublicNode:** may exports contain values read from an endpoint?
