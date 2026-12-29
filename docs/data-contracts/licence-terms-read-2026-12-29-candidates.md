# Licence terms read on 2026-12-29: candidate providers (#195)

**Research evidence. It selects and activates nothing, and is not a legal opinion.** No candidate has a row in [`source-licences.json`](source-licences.json).

Read the same way as [the sources in use](licence-terms-read-2026-12-29.md): a browser assistant opened the pages for the designated owner, and the quotes are as reported. The marks mean the same. A person should confirm a quote on its page before a decision rests on it.

## Overview

| Candidate | Display | Storage | Derived scores | Export | Our API | Model training | Credit | After the end |
|---|---|---|---|---|---|---|---|---|
| CoinMarketCap, standard plans | Limited: private users of one product | Limited: temporary | Limited | Limited | Forbidden | Silent | Required | Unclear |
| Coin Metrics Community | Forbidden for commercial use | Limited | Forbidden for commercial use | Forbidden for commercial use | Forbidden for commercial use | Unclear | Required | Limited |
| Kaiko, data subscription | Limited: customers | Unclear | Limited: internal | Forbidden for raw data | Limited | Silent | Silent | Limited: destroy |
| Pyth, business plan | Limited | Unclear | Limited, may be distributed | Forbidden for raw data | Forbidden for raw data | Forbidden without consent | Keep notices | Limited: delete at once |
| Chainlink data feeds | Unclear | Silent | Silent | Silent | Silent | Silent | Silent | Silent |
| OpenSea | Forbidden without permission | Limited | Unclear | Forbidden without permission | Forbidden without permission | Silent | Required | Limited |
| ECB reference rates | Limited: name the ECB | Unclear: no period stated | Limited: say so | Limited | Limited, paid API unclear | Silent | Required | Silent |

**The ECB rates are the only candidate whose published terms allow display and computed rates on our site, with conditions.** Keeping a history of the raw rates is not settled there either. Every other candidate needs a contract or an answer from the provider.

## CoinMarketCap

Pages: [commercial API terms](https://coinmarketcap.com/legal/pro-api-terms-commercial/), [personal API terms](https://coinmarketcap.com/legal/pro-api-terms-personal/), [pricing](https://coinmarketcap.com/api/pricing/), [API reference](https://coinmarketcap.com/api/documentation/pro-api-reference/cryptocurrency), [keyless API](https://coinmarketcap.com/api/documentation/pro-api-reference/keyless-public-api/) (no dates), [supply method](https://support.coinmarketcap.com/hc/en-us/articles/360043396252-Supply-Circulating-Total-Max) (30 October 2026). The address first listed, `/api/terms/`, showed an error.

Plans: Basic (free), Builder, Startup, Growth and Professional are "standard". Enterprise is a custom contract, so every point there is unclear.

- **Display:** one registered product, for users with "personal, non-commercial purposes". Institutional and professional users are not covered. More than 100,000 users a month may need Enterprise.
- **Storage:** "temporarily store the Content", as far as the product needs it. No period is given and no archive right.
- **Derived:** no "derivative works" outside the licence. Our own scores and capitalizations are not expressly cleared.
- **Export:** only inside the product, "not on a standalone basis".
- **API:** the pricing page rules out passing the data on, "whether through your own API".
- **Credit:** "Data provided by CoinMarketCap.com", prominent, with a link.
- **After the end:** the licence ends. Nothing found on deleting data or keeping results.
- **Personal terms:** only "for your own personal use". They do not fit our use.
- **Open:** the commercial terms describe a paid registration, while the pricing page counts free Basic as commercial. For the keyless API no commercial licence was found.

### Circulating supply

- **Plan:** listed on every plan from Basic and in the keyless quotes. No call was tested.
- **Method:** an approximation of the public float. Locked and insider holdings are left out, even when unlocked. A verified figure usually needs trading on at least three tracked exchanges and a review.
- **Self-reported and verified:** separate fields, `circulating_supply` and `self_reported_circulating_supply`. The self-reported figure is shown "alongside the CMC-verified CS", "without any ranking implications". No field that says "verified" was confirmed, so a value alone does not prove it.
- **Show it:** limited, under the display rule above.
- **Store its history:** temporary only. The plans reach back one year (Basic), three years (Builder) or to 2013 (Startup and up). That is what can be requested, not what may be kept.
- **Publish a capitalization computed from it:** unclear. Their own `market_cap` field is covered by the same limits.

## Coin Metrics

Pages: [licence of the Community data](https://github.com/coinmetrics/data/blob/master/LICENSE), [API access](https://github.com/coinmetrics/product-docs/blob/master/docs/access-our-data/api/README.md), [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/legalcode.en) (no dates). The old terms address now leads to a product page of Talos.

- **Community:** "for non-commercial use", under CC BY-NC 4.0: "for NonCommercial purposes only". This rules it out for our site.
- **After the end:** the rights "terminate automatically" on a breach (6(a)). They return if it is cured within 30 days of its discovery (6(b)).
- **Paid products:** no public contract was found. All points are unclear.

## Kaiko

Pages: [terms](https://www.kaiko.com/terms), [legal documents](https://www.kaiko.com/legal-and-regulatory-documents), [contracts](https://www.kaiko.com/about-kaiko/pricing-and-contracts), [on-chain terms](https://www.kaiko.com/on-chain-terms-of-use) (no dates).

- **Display:** "display to Client's customers" (1.1(a)(ii)). A public website is not addressed.
- **Derived:** "used internally by Client". A product for customers must "seek consent" (1.1).
- **Export:** customers "shall not have any ability to download" the data.
- **API:** nothing that is "a substitute for access" (1.1(c)). A small exception has no number.
- **After the end:** "destroy" the data (10.4). Results already published are not addressed.
- **Plan:** by contract only. The index licence and the on-chain feeds have terms of their own.

## Pyth

Pages: [subscription terms](https://www.dourolabs.xyz/Subscription-Terms.pdf) (1 December 2026), [website terms](https://www.pyth.network/legal/terms-conditions) (7 August 2025), [plans](https://app.pyth.com/products) (no date).

- **Display:** on a business plan, "display, or permit the display" inside a product (2.1(b)). The plans for individuals are personal.
- **Derived:** may "distribute such Derived Data" when the data cannot be recovered from it (2.1(c)). Competing indices are limited.
- **Export and API:** no "data feed, file" of raw data. The terms include data read from a chain.
- **Training:** needs "prior written consent" (1.4(i)).
- **After the end:** "immediately delete all Data" (4.2).
- **Website:** "private, non-commercial informational purposes only".
- No licence was found for reading the on-chain price without a subscription.

## Chainlink data feeds

Pages: [data feeds](https://docs.chain.link/data-feeds), [getting started](https://docs.chain.link/data-feeds/getting-started) (no dates). The [terms](https://chain.link/terms) page showed no text.

- The documentation explains how to read a feed. No rule on publishing its values was found. That is not a permission.

## OpenSea

Pages: [terms](https://opensea.io/tos) (20 October 2026), [API overview](https://docs.opensea.io/reference/api-overview), [API keys](https://docs.opensea.io/reference/api-keys).

- **Display:** no right to "Commercialize the API" "without OpenSea's express written permission" (7.1).
- **Export and API:** the same section forbids to "Share, distribute" the data.
- **Storage:** removed or changed data must follow "within 24 hours".
- **Credit:** displayed items "link back to the OpenSea marketplace".
- No commercial plan was found. Its token prices come from CoinGecko, so they are not independent of it.

## European Central Bank

Pages: [copyright](https://www.ecb.europa.eu/services/using-our-site/disclaimer/html/index.en.html), [reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html) (no dates).

- **Use:** "make free use" of information taken directly from the ECB, reproduced accurately.
- **Storage:** the wording is broad, but names no cache, archive or period. Keeping raw rates as history is therefore unclear, not expressly permitted.
- **Credit:** "the ECB must be cited as the source".
- **Derived:** a change, such as a computed rate, "must be stated explicitly".
- **Sold documents:** tell the buyer that the data can be "obtained free of charge". Whether this covers a paid API is not stated.
- The rates are "for information purposes only" and should not be used for transactions.

## Questions for the providers

Only the owner contacts a provider.

1. **CoinMarketCap:** may we publish scores, ranks and capitalizations computed from the supply figure, and keep dated snapshots? What do professional users, exports and our own API need? What may stay after the plan ends? Which agreement covers Basic?
2. **Pyth:** what does a business plan cost and cover? May published results stay after it ends? Does the on-chain price need a subscription?
3. **Kaiko:** may scores be shown on a public website and served through our API? May they stay after the contract?
4. **Chainlink:** may feed values, and results made from them, be published?
5. **Coin Metrics:** what are the paid terms for supply data?
6. **OpenSea:** is there a commercial licence for sales data, and does it cover scores?
7. **ECB:** does the rule on sold documents apply to a paid API? May raw rates be kept as history without a time limit?
