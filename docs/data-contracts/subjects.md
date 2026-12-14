# Data contract: subject references

Version: 1.0.0
Status: proposed (issue #156, parent #110)
Library: `worker/lib/subject.js` · Tests: `test/subject.mjs` · Identifiers: [`identifiers.md`](identifiers.md)

## The rule

Everything below must carry a **subject reference**:

- every stored or published score, capitalization, rank, alert, watchlist entry and export row;
- every API payload, and every item in an `/api/v1` response.

A subject reference has this shape:

```json
{ "subject_type": "asset", "subject_id": "ast_26ej70mqerb18wbzefnzafs2yt" }
```

`validatePayload()` rejects a payload that has no subject. A number whose subject is unresolved, tombstoned or mismatched is **withheld**: its value is `null` and a `reason` is given. It is never published with a guessed subject.

A model version declares the subject types it accepts (`accepts: [...]`). Applying it to any other type is `mismatched` and yields no number. #112 enforces this in the model registry.

## Subject types

| Type | `subject_id` | Question the number answers | Quantity | Unit | Direction | Model families | Never compare with |
|---|---|---|---|---|---|---|---|
| `wallet` | EVM address, lower case | How creditworthy is this wallet's on-chain behaviour? | wallet creditworthiness | score 300–850 | higher is better | wallet-credit | asset, protocol, portfolio |
| `asset` | `ast_…` | How severe could loss or impairment be for holders of this economic asset? | risk severity | per model version (#112) | higher is worse | asset-risk, rwa-asset-risk, stablecoin-risk | wallet, protocol, portfolio |
| `deployment` | `dep_…` | What risk does this specific chain deployment add (bridge, wrapper, contract)? | risk severity | per model version | higher is worse | deployment-risk | wallet, portfolio |
| `protocol` | `prt_…` | How risky is it to deposit into this protocol? | protocol risk | composite 0–100 (legacy) | higher is safer (legacy scale) | protocol-risk | wallet, asset, portfolio |
| `portfolio` | `pfo_…` (minted by the portfolio feature) | What is the aggregate exposure of these holdings, looked through to assets? | portfolio aggregate | derived | per aggregate | portfolio-aggregate | wallet, asset, protocol |
| `nft_collection` | `col_…` | How large and how liquid is this collection (indicative, #172)? | market size | USD, indicative | larger is not safer | nft-indicative | asset |
| `issuer` | `ent_…` | Who controls issuance, freezing, upgrades and custody? | none (these are facts, #151) | facts | n/a | none | asset, protocol |

**Wallet creditworthiness, asset risk severity, protocol risk and the portfolio aggregate are four different quantities.** They never share a chart, a sort or a band.

The list of types can be extended: adding one is a minor version. The vocabulary in #262 (`quantity.js`, session 05) holds three of these types and is a consumer of this one.

### Portfolio

A portfolio is a **derived** subject: a set of holdings looked through to assets. `lookThrough()` groups holdings by economic asset, so one asset held on two chains is one `asset` subject with two `deployment` legs. A portfolio figure is never stored as a wallet score.

## States

| Status | Meaning |
|---|---|
| `valid` | the reference is well formed and, for registry types, resolved |
| `missing` | the payload has no subject |
| `unknown-type` | the `subject_type` is not in the table above |
| `malformed` | the id has the wrong shape for its type. This includes a ticker, a slug or an id of the wrong kind. |
| `unresolved-id` | the id is well formed but not in the registry |
| `tombstoned` | the id resolves to a tombstone (#152) |
| `mismatched` | the model does not accept this subject type |

## Inventory: current score producers and their subject types

| Producer | Today | Subject type |
|---|---|---|
| `health_scores` in `migrations/0001_init.sql` (300–850, keyed by `wallet`) | stored, wallet only | `wallet`. This legacy table is grandfathered; new score tables must have `subject_type` and `subject_id` columns, and the test enforces it. A header table that holds one row per batch is exempt only when its named per-subject child table carries both columns: `rank_snapshots` → `rank_snapshot_rows` (#165). |
| `/api/wallet-score` | multi-chain wallet score | `wallet`. A `subject` field is **added** by this change; no existing field changed. |
| `/api/score/{slug}` (0–100 protocol composite, not stored) | keyed by a third-party slug | `protocol`. The additive `subject` field waits for the slug→`prt_` mapping (#159), and for #265, which is rewriting the same handler block. |
| `assets/js/rwa-asset-score.js` | browser; reuses 300–850 for an asset; its subject switches between "user's largest RWA" and "market leader"; protocol rows are scored with the protocol's name passed as the issuer | two subjects: the user's held view (`wallet`) and the market row (`asset`). The protocol rows are `protocol`. The UI change is #108. |
| `alert_rules` in `migrations/0007_alerts.sql` | requires a wallet even for `price` and `protocol_event` alerts, whose real subject sits in `params_json` | `wallet` for wallet rules. Price rules → `asset` and protocol rules → `protocol` in #116. |
| `watchlists` in `migrations/0002_watchlists.sql` | free-text `protocol` / `token` item | `protocol` / `asset` after #159 |

## Compatibility

All changes are additive. `/api/wallet-score` and `/api/score/{slug}` keep their shapes, and the legacy scales stay as they are until the versioned endpoints planned in #112. No consumer may depend on the `subject` field before this contract is marked stable. Rollback is removing the field.

## History

- 1.0.0: first version (#156).
