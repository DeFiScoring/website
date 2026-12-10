# Data contract: asset classification and control facets

Vocabulary version: 1.0.0
Status: proposed (issue #151, parent #110)
Library: `worker/lib/classification.js` (`VOCABULARY_VERSION`)
Tables: `registry_labels` and `registry_control_facets` ([`registry.md`](registry.md), #150)
Tests: `test/classification.mjs`

## 1. What existed before

Each list used its own free-text category, and each item could carry only one:

- `_data/protocols.yml`: `lending | dex | liquid_staking | yield | derivatives | stablecoin`.
- `worker/lib/defi-protocols.js` yield tokens: a `category` plus a `priceModel`.
- `assets/js/rwa-asset-score.js`:
  - display strings such as "Tokenized Treasury";
  - for protocol rows, a category **guessed by regular expression on the provider's name**, defaulting to "Tokenized Treasury" when nothing matched.
- `worker/lib/nft.js`: only `standard` and a marketplace `verified` flag.

None of this is changed here; #159 maps the old values onto labels.

## 2. Classes

| Class | Definition | Inclusion test | Sub-labels |
|---|---|---|---|
| `nft_collection` | A set of non-fungible tokens under one collection contract or mint authority | The subject is a `col_` id, or its deployments are ERC-721/ERC-1155 or equivalent | none |
| `receipt` | A claim on another asset held elsewhere | A registry edge (`wraps`, `receipt_of`, `bridged_from`, `underlying_of`) points to the represented asset | `wrapped`, `rebasing`, `staking_receipt`, `lp`, `bridged` |
| `stablecoin` | Aims to hold a fixed value against a reference currency | Issuer documentation or the mechanism states a peg target. The observed price does not decide inclusion. | `fiat_backed`, `crypto_collateralized`, `algorithmic` |
| `rwa` | A claim on an off-chain asset | An identified issuer or custodian holds the asset and publishes how the token maps to it | `treasury`, `private_credit`, `real_estate`, `commodity`, `fund` |
| `protocol_token` | Issued by or for a protocol (governance, fee, utility) | An `issued_by` edge links it to a protocol entity, or the protocol documents it as its own | `governance`, `utility`, `fee` |
| `native_crypto` | The native asset of a chain, with no issuer contract | It has a `slip44` (native) deployment on the chain it secures | none |

`unclassified` is an **outcome**, never a stored label. An asset without evidence for any class is unclassified. No default is assigned, and no class is ever inferred by matching a string or regular expression against a provider's name or free-text category. Provider categories map to classes only through an exact, reviewed table (`PROVIDER_CATEGORY_MAP`). Anything else, including the inputs of the old browser fallback, is `unclassified`.

## 3. Multiple labels and the primary class

An asset may carry several labels. Examples:

- `stablecoin` + `rwa` (a treasury-backed stablecoin);
- `receipt` + `stablecoin` (a savings wrapper around a stablecoin).

Each label row has `valid_from`/`valid_to`, a source, a confidence and provenance.

**Primary class (used for model selection):** at most one open label per subject is primary.

- If a steward marked one label primary, with the reason recorded in its event, that label is primary.
- Otherwise the primary class is the first class the asset carries in this precedence order:

`nft_collection` > `receipt` > `stablecoin` > `rwa` > `protocol_token` > `native_crypto`

The order puts first the class whose risk a holder bears most directly. A receipt's holder bears the wrapper's risk before the underlying's, and a stablecoin's holder relies on the peg before the backing's asset class.

Classification states:

- `classified`: one class.
- `multi-labelled`: several classes, one primary.
- `unclassified`: none.

## 4. Label states

| State | Meaning |
|---|---|
| `asserted` | one source |
| `corroborated` | a second, independent source asserted the same label. The existing row is promoted; it is not duplicated. |
| `disputed` | under correction (#158). Excluded from peer groups. |
| `expired` | closed at `valid_to`, and still visible in as-of reads |

## 5. Control facets

| Facet | Question |
|---|---|
| `issuer_control` | Who can mint or burn supply? |
| `freeze` | Can any party freeze or blacklist holders? |
| `upgrade` | Who can change the contract logic (proxy admin, timelock)? |
| `custody` | Who holds the backing assets or keys? |

Each fact is dated and sourced, and its `value_state` is one of:

- `value`, with a typed value;
- `none`, meaning the capability was **verified absent**;
- `unknown`, meaning it was **not assessed**.

`none` and `unknown` are never merged. They serialize with different `value_state` and `reason` values (`verified-absent` and `not-assessed`). A facet with no row at all reads as `unknown`. A new fact closes the previous one at its effective time, so the earlier value, including an earlier `unknown`, stays visible in as-of reads.

The API (#157) returns each facet with:

- `as_of` (valid from);
- `observed_at`;
- `source_ref`;
- `evidence_locator`.

The response metadata links `METHODOLOGY_URL` (`/methodology/#classification`).

## 6. Provenance

Every label and facet write needs full provenance and a reason (`MISSING_PROVENANCE` / `MISSING_REASON` otherwise). Each write is batched with its `registry_events` row.

## 7. Adding a class

1. Add the class to `CLASSES` with `added_in` set to the new vocabulary version, plus its definition, inclusion test and sub-labels. Bump `VOCABULARY_VERSION` (a minor version) and this document.
2. Decide where it goes in the primary-class precedence, and say why in the pull request. Moving an existing class in the order is a major version, because it changes existing primaries.
3. Existing classes are **never renamed or removed**. A retired class stops being assigned, and its open labels are expired with a reason. Label rows store the class name, not a position, so adding a class changes no existing row; the test checks this.
4. Sub-labels can be added to a class in a minor version.

## History

- 1.0.0: first version (#151).
