---
layout: default
title: How capitalization is ranked
permalink: /methodology/capitalization/
description: Which prices and supplies a capitalization is computed from, when no figure is shown, how the first ranked cohort is chosen and grown, and what coverage means.
noindex: true
sitemap: false
toc: true
crumb: How capitalization is ranked
crumb_parent: { title: Methodology, url: /methodology/ }
---
{%- comment -%}
  Published copy of the source hierarchy (#161), the selection (#169), the
  expansion (#170) and the coverage rules (#167). The API links here
  (METHODOLOGY_URL in worker/handlers/v1/rankings.js and coverage.js,
  SELECTION_URL in worker/lib/cohort-selection.js), so the permalink and the
  section ids must not change. The full texts are docs/methodology/
  capitalization-sources.md, first-cohort-selection.md and cohort-expansion.md,
  and docs/data-contracts/capitalization.md.
  test/capitalization-page.mjs checks this page against the code.
{%- endcomment -%}
<div class="legal-page" markdown="1">

# How capitalization is ranked

Part of the [methodology](/methodology/#ranking). This page says where a ranked figure comes from, when none is shown, which assets are ranked first, and what "coverage" means.

**No live ranking is published yet.** The research pages use synthetic demo data. Two limits below still have to be measured, and until they are set the rules here select no price and no supply.

Rank measures size. It says nothing about safety or quality, and it is not advice.

## Sources {#sources}

**Source hierarchy version 1.0.0. Effective 2026-12-01.**

Each figure is computed from stored observations. Each observation names its source and the time it was observed.

### Price

The best usable price is the one from the most preferred kind of source, and then the most recent.

| Asset | Order of preference |
|---|---|
| Most assets | trading venue, then aggregator, then oracle |
| Stablecoins | trading venue, then aggregator, then oracle |
| Real-world assets | the issuer's stated net asset value, then trading venue, then aggregator |

- Only prices observed in US dollars are used.
- Sources that take their data from one another count as one source.
- Prices from independent sources are compared. If they differ by more than the tolerance, no figure is shown.
- If fewer than 2 independent sources agree, the figure is shown and marked `single-source`.

### Supply

A capitalization uses **circulating** supply only: units held outside the issuer's control. Treasury, locked, vesting and burned units are left out. Total or maximum supply is never used in its place.

The order of preference is: read from the chain, then reported by the issuer, then computed by a third party with a published method.

When sources report different circulating supplies, each value and its source are listed, with the one that was used and why.

### Verdicts

| Verdict | Figure shown | Meaning |
|---|---|---|
| `adequate` | yes | Independent sources agree. |
| `single-source` | yes, marked | Only one independent source. |
| `divergent-definitions` | yes, with the differences | Sources define or count circulating supply differently. |
| `stale-input` | no | The price or the supply is too old. |
| `licence-restricted` | no | A source does not allow its data to be published. |
| `conflicting` | no | Independent prices disagree, or a source contradicts itself. |
| `no-attributable-supply` | no | No circulating supply from a named source. |
| `no-price` | no | No usable price. |
| `policy-not-calibrated` | no | A limit in these rules is not set yet. |

### Not set yet

The price tolerance and the supply divergence limit are to be set after a baseline measurement. Setting either publishes a new version.

## Which assets are ranked first {#selection}

**Selection version 1.0.0.**

The first list is the **first 25 eligible assets by published snapshot**. Nobody picks it by hand, and it is not a claim that the list is complete.

1. Each candidate is matched to one identity in the registry and checked against the [inclusion policy](/methodology/inclusion-policy/).
2. Its capitalization is computed from its price and circulating supply.
3. The 25 largest that pass are selected. If two are equal, the lower asset ID comes first.
4. A larger asset that is not ranked is listed with the reason. So is an asset whose size cannot be compared. No other asset is moved up without saying so.

## How the list grows {#expansion}

**Expansion version 1.0.0.**

The list grows in steps: 25, then 50, then 100. A step is allowed only after the current list has met every check on 7 consecutive daily snapshots. The checks cover the age of the data, the share of assets without a figure, rank changes that the data does not explain, and running cost. Their limits are not set yet, so no step can be taken. Growing past 100 needs a new decision.

When the list grows, a rank that moves only because new assets joined is marked `cohort-growth`, so that it is not read as a market move.

## Coverage {#coverage}

**Coverage rules version 1.1.0.**

- **By number of assets:** ranked assets divided by eligible assets. Eligible assets that fall outside the first 25 count in the total, so the figure shows how much of the eligible catalogue is ranked.
- **By value:** the sum of ranked capitalization divided by a named reference total. Without a licensed reference total it is shown as `not-available`, never as 100%.

Coverage is of the catalogue, or of the reference that is named. It is never a share of "the market" unless the reference is a stated market total. The assets left out are counted by reason.

## Related rules

- [How the arithmetic works](/methodology/#cap-arithmetic)
- [Counting each asset once](/methodology/#counting-once)
- [Reporting an error](/methodology/corrections/)

A published snapshot keeps the version of each rule it was built with. A correction is published as a new revision; the earlier one stays readable.

## Changelog

- **1.0.0** (2026-12-01): first version of the source rules. It sets the order of sources and the definitions of supply. The limits on how far sources may differ are still to be set.

</div>
