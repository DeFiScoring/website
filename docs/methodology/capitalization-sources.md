# Capitalization sources: hierarchy and evidence adequacy

**Version 1.0.0. Effective 2026-12-01.** Code: `worker/lib/source-policy.js`
(`SOURCE_POLICY_V1`). Issue #161.

This policy decides which stored observations (#160) a capitalization is
computed from, and when the evidence is not enough to compute one or to
publish it. The selector is a pure function of the observations, the source
registry and the policy version. The same inputs under the same version
always give the same answer. Every observation it is given is either chosen
or rejected with a reason. The policy version is stamped on every
`cap_observations` row (`source_policy_version`) and will appear in API
metadata (#166).

The wallet dashboard's price fallback (`worker/lib/prices.js`) is a separate
path and is not changed by this policy.

## Source registry

Each source entry records:
- `source_id`;
- `kind`;
- what it can attest (`price`, `supply:<definition>`, FX, NAV, floor);
- `licence_class` (from #114 and #195);
- `independence_group`.

Sources that derive from one another share an independence group, and two
sources in one group count as one.

## Price hierarchy

Ordered tiers by source kind. A class without its own list uses `default`.

| Class | Tiers (first preferred) |
|---|---|
| `default` | `venue` > `aggregator` > `oracle` |
| `stablecoin` | `venue` > `aggregator` > `oracle` |
| `rwa` | `issuer_nav` > `venue` > `aggregator` |

- Only `observed` prices in USD are used. Other statuses and currencies are rejected with a reason.
- The chosen price is the best usable observation: the highest tier, then the most recent.
- **Agreement.** The best price from each independence group is compared with the chosen price. If any differs by more than `tolerance_bps`, the verdict is `conflicting`: the cap is withheld and no number is shown. With fewer than `min_independent_groups` (2) agreeing groups, the cap is computed and flagged `single-source`.
- **A source that contradicts itself.** If one source states two different values for the same latest instant, for price or for circulating supply, nothing shows which is right. The verdict is `conflicting`, both rows are rejected as `source-contradicts-itself`, and no cap is computed. Two rows with the same value are not a contradiction; the lower observation id is cited. A corrected value must be recorded as a restatement (`supersedes`), which removes the replaced row from the read.
- **Maximum age.** Ages are judged by `worker/lib/freshness.js` (#146), the single place freshness thresholds are compared, using the `price_observation` and `supply_observation` budgets. In version 1.0.0 every tier shares its dataset's budget. Those budgets are provisional until the #146 baseline is approved, and the selector reports `freshness_budget: provisional` while they are. An expired input is rejected. A `stale` input is rejected under `stale: withhold`, which is the 1.0.0 setting, or used and flagged under `stale: flag`.

## Supply hierarchy

Circulating supply must be **independently attributable**:
- Its source is named.
- It must attest `supply:circulating`.
- If it shares an independence group with the price source, the result is flagged `single-source`.

Preferred attribution order, decided in this version: `chain_derived` > `issuer_reported` > `third_party_computed`. Chain-derived supply must document its exclusions; issuer-reported supply should carry an attestation reference; third-party supply must have a published methodology.

### Definitions

- **circulating**: units held outside the issuer's control. It excludes the treasury, locked or vesting balances, burned units, and units bridge-escrowed on another chain (counted once, per #164).
- **total**: all units issued and not burned.
- **max**: the protocol's hard cap, where one exists.
- **distributed**, **represented** and **nft_eligible**: cohort-specific measures (#171, #172).

A capitalization is computed only from a `circulating` supply. Total or max supply is never substituted. With no attributable circulating supply, the verdict is `no-attributable-supply`.

### Divergent definitions

All observations are stored and every observed definition is listed in `definitions`. When more than one source reports circulating supply, a divergence report gives:
- each value, its source and its stated exclusions;
- the exact percentage spread;
- which value was chosen and why.

Sources diverge when their exclusions differ, or when the spread exceeds `divergence_bps`. The cap is then computed from the chosen value and labelled `divergent-definitions`.

## Verdicts

| Verdict | Cap computed | Published |
|---|---|---|
| `adequate` | yes | yes |
| `single-source` | yes, flagged | yes |
| `divergent-definitions` | yes, divergence shown | yes |
| `stale-input` | only under `stale: flag` | per flag |
| `licence-restricted` | yes, internally | no |
| `conflicting` | no | no |
| `no-attributable-supply` | no | no |
| `no-price` | no | no |
| `policy-not-calibrated` | no | no |

Precedence, when several apply:
`policy-not-calibrated` > `conflicting` > `no-attributable-supply` > `no-price` > `stale-input` > `licence-restricted` > `divergent-definitions` > `single-source` > `adequate`.
All applicable flags are returned with the verdict.

## Licensing

Before a value appears in a public response, every chosen source must have a recorded `licence_class` listed in `publishable_licence_classes` (version 1.0.0: `redistributable`). A source with no recorded class is never published. The licensing decisions themselves are an owner action (#195, #114).

## Placeholders

The following thresholds are **to be set after baseline measurement**. While
either is a placeholder, the published policy selects nothing and every
verdict is `policy-not-calibrated`. Each can be replaced only by a reviewed
change that publishes a new version.

| Parameter | Meaning |
|---|---|
| `price.tolerance_bps` | Maximum deviation of an independent price from the chosen price. |
| `supply.divergence_bps` | Spread above which circulating sources are reported as divergent. |

## Methodology references (to consult)

- The public methodology and API terms of the price and market-data aggregators the product calls today (see `worker/lib/prices.js`). This policy makes no claim about their contents.
- Issuer supply attestations, where an issuer publishes them.

## Changelog

- 1.0.0 (2026-12-01): first version. It sets the tiers, the supply attribution order and the definitions, with tolerance and divergence thresholds still to be set.
