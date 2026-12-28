# Data contract: subject references

Version: 1.2.0
Status: proposed (issue #156, parent #110). Risk-research review pending.
Library: `worker/lib/subject.js` · Tests: `test/subject.mjs` · Identifiers: [`identifiers.md`](identifiers.md) · Quantities: [`quantities.md`](quantities.md)

The three tables marked GENERATED are rendered from `worker/lib/subject.js` (`renderSubjectTables()`). `test/subject.mjs` fails when they differ from the library; `node test/subject.mjs --write` regenerates them.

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

### Subjects and quantities together

`validateQuantityPayload(payload)` checks a new payload against both contracts:

- the payload has a valid contract subject. A missing subject, an unknown type, a malformed id, and a subject given only in the legacy `{type, id}` shape are all refused;
- every value tagged with a `quantity` passes the [quantity contract](quantities.md);
- every tagged value's `subject_type` equals the subject in force where it sits. A nested object with its own `subject` (for example a portfolio's per-asset legs) sets the subject for its subtree. A wallet payload that carries an asset `risk_severity` is refused.

The same check is available without id grammar as `validatePayload(payload, { requireSubject: true })` in `worker/lib/quantity.js`. It is opt-in, so legacy payloads are not passed through it.

## Subject types

<!-- BEGIN GENERATED: types -->
| Type | `subject_id` | Question the number answers | Measure | Quantity (#174) | Unit | Direction | Model families | Never compare with |
|---|---|---|---|---|---|---|---|---|
| `wallet` | EVM address, lower case | How strong is this wallet's on-chain record under fixed rules? | `wallet_creditworthiness` | `wallet_creditworthiness` | index points, integer 300–850 | higher_is_more_creditworthy | wallet-credit, wallet-health-legacy | asset, deployment, protocol, portfolio |
| `asset` | `ast_…` | How severe could loss or impairment be for holders of this economic asset? | `asset_risk_severity` | `risk_severity` | severity level; cut-offs per model version (#178) | higher_is_more_risk | asset-risk, rwa-asset-risk, stablecoin-risk, rwa-asset-heuristic | wallet, protocol, portfolio |
| `deployment` | `dep_…` | What additional risk does this specific chain deployment add (bridge, wrapper, contract)? | `deployment_risk_severity` | `risk_severity` | severity level; cut-offs per model version (#178) | higher_is_more_risk | deployment-risk | wallet, portfolio |
| `protocol` | `prt_…` | How risky is it to deposit into this protocol? | `protocol_safety_legacy` | none published; the legacy number is inventoried as `risk_severity`, legacy scale | 0–100 composite (legacy GET /api/score/{slug}) | higher_is_safer (legacy; opposite to risk_severity, non-conforming) | protocol-safety | wallet, asset, portfolio |
| `nft_collection` | `col_…` | How large and how liquid is this collection (indicative, #172)? | `nft_indicative_value` | `market_size` | currency amount, indicative, collection-level | none | nft-indicative | asset |
| `entity` | `ent_…` (input alias `issuer`, deprecated) | Who controls issuance, freezing, upgrades and custody (facts, not a score)? | `none` | none (facts, #151) | facts (#151 control facets) | none | none | asset, protocol |
| `portfolio` | `pfo_…` (minted by the portfolio feature) | What is the aggregate exposure of this set of holdings, looked through to assets? | `portfolio_aggregate` | `market_size` (portfolio_total_value) and `risk_severity` (portfolio_risk_severity), as separate values | derived from looked-through holdings; never stored as a wallet score | per value: none for the total, higher_is_more_risk for the risk | portfolio-aggregate | wallet, asset, protocol |
<!-- END GENERATED: types -->

**Wallet creditworthiness, asset risk severity, the protocol number and the portfolio aggregate are four different measures.** They never share a chart, a sort or a band.

The list of types can be extended: adding one is a minor version. `worker/lib/quantity.js` mirrors `SUBJECT_TYPES` literally, because it is a financial root and may not import `ids.js`; both test suites fail if the two lists differ.

### Vocabulary: `entity`, and the `issuer` alias

Since 1.1.0 the type for `ent_…` ids is **`entity`**. That matches the `/api/v1` schema (`read-api-v1.schema.json` `$defs.subject`), `worker/handlers/v1/assets.js` and the `correction_requests` CHECK constraint, all of which were already live. `issuer`, the 1.0.0 name, is still accepted on input as a deprecated alias: `parseSubject` normalizes it to `entity` and reports `normalized_from: "issuer"`. Output always uses `entity`.

`fx_pair` appears in a `subject_type` column (`fx_observations`, `migrations/0027_cap_observations.sql`), but it is an **observation key, not a subject**: an FX rate keyed by `BASE/QUOTE`. It is listed in `NON_SUBJECT_KEYS` and `parseSubject` never accepts it.

### Owner decisions

Decided by the owner on 22 December 2026 (#156), and recorded in `SUBJECT_QUESTIONS[type].decided`. Nothing is pending.

- **`protocol`: legacy only.** The Protocol Safety Score stays the only published protocol number, labelled legacy. It stays inventoried under `risk_severity` with its 0–100 legacy scale and its **non-conforming `higher_is_safer` direction** (`quantity.js` `LEGACY_INVENTORY` id `protocol_safety_score`). No conforming `risk_severity` is published for a protocol. The quantity contract still accepts one, so draft models can be registered; publishing one needs a new owner decision and a validated model.
- **`portfolio`: two separate values.** Total value is a `market_size`, and aggregate risk is a `risk_severity` over looked-through assets. Each carries its own quantity tag, and they are never combined into one score. This decides what the figures mean. It does not define how aggregate risk is computed, and no payload carries these tags yet.

### Portfolio

A portfolio is a **derived** subject: a set of holdings looked through to assets. `lookThrough()` groups holdings by economic asset, so one asset held on two chains is one `asset` subject with two `deployment` legs. A portfolio figure is never stored as a wallet score.

## States

| Status | Meaning |
|---|---|
| `valid` | the reference is well formed and, for registry types, resolved |
| `missing` | the payload has no subject |
| `unknown-type` | the `subject_type` is not in the table above (and is not the `issuer` alias) |
| `malformed` | the id has the wrong shape for its type. This includes a ticker, a slug or an id of the wrong kind. |
| `unresolved-id` | the id is well formed but not in the registry |
| `tombstoned` | the id resolves to a tombstone (#152) |
| `mismatched` | the model does not accept this subject type |

## Inventory: every current score producer and its subject type

<!-- BEGIN GENERATED: inventory -->
| Producer | Today | Subject type | Status |
|---|---|---|---|
| `health_scores` in `migrations/0001_init.sql` | 300–850, keyed by `wallet`; written by `POST /api/health-score` | `wallet` | grandfathered (address column, no subject columns) |
| `POST /api/health-score`, `GET /api/health-score/{wallet}/history` | legacy wallet index (#173) | `wallet` | no `subject` field yet; additive, as for `/api/wallet-score` |
| `GET /api/score-explanation`, `/badge/{wallet}`, `/card/{wallet}` | read the stored wallet index back | `wallet` | no `subject` field yet |
| `/api/wallet-score` | multi-chain wallet score | `wallet` | carries `subject` (additive); validates |
| `/api/score/{slug}` | 0–100 Protocol Safety Score, not stored, keyed by a third-party slug | `protocol` | carries `subject` for a slug with a current #159 mapping (`protocolSubjectForSlug`, added by `serveLegacyProtocol` when the answer is served); absent without a mapping |
| `assets/js/rwa-asset-score.js` | browser; reuses 300–850 for an asset; its subject switches between "user's largest RWA" and "market leader"; protocol rows are scored with the protocol's name passed as the issuer | two subjects: the user's held view (`wallet`) and the market row (`asset`); protocol rows are `protocol` | UI change is #108; withholding is #121 |
| `alert_rules` in `migrations/0007_alerts.sql` | requires a wallet even for `price` and `protocol_event` alerts, whose real subject sits in `params_json` | `wallet` for wallet rules; price → `asset`, protocol → `protocol` | grandfathered; #116 |
| `watchlists` in `migrations/0002_watchlists.sql` | free-text `protocol` / `token` item | `protocol` / `asset` | grandfathered; after #159 |
| `POST /api/intel/event` → `intel_events` (`defi_score`); `intel_daily_aggregates` | client-reported wallet index keyed by a hashed wallet | `wallet` (hashed; not a subject reference) | grandfathered |
| `/api/v1` rankings and capitalization (`rank_snapshot_rows`, `cap_observations`, `fdv_observations`, `tvl_observations`) | circulating market cap, FDV, TVL, rank | `asset`, `nft_collection` (TVL: `protocol`) | subject columns; `/api/v1` items carry `subject` |
| `/api/v1` assets and entities (`worker/handlers/v1/assets.js`) | registry facts | `asset`, `entity` | carries `subject`; `entity` is canonical since 1.1.0 |
| `fx_observations` (`migrations/0027_cap_observations.sql`) | FX rates | none: `fx_pair` is an observation key, not a subject | listed in `NON_SUBJECT_KEYS` |
| `model_evaluations`, `dimension_values` (`migrations/0020_risk_lineage.sql`) | model outputs, severities, confidence, coverage | `asset` (and any type a model accepts) | subject columns |
| `risk_snapshots` → `risk_snapshot_items` (planned `/api/v1/snapshots`) | published asset severity | `asset` | subject columns; the public item emits `subject: {type, id}`, which moves to the contract shape additively (snapshot owner) |
| `risk_overrides` (`migrations/0034_risk_overrides.sql`) | severity floor per dimension | `asset` | subject columns; payload emits `{type, id}` (override owner) |
| `correction_requests` (`migrations/0036_correction_requests.sql`) | requests against a subject | `asset`, `nft_collection`, `deployment`, `entity`, `protocol` | subject columns; CHECK uses canonical types |
| NFT indicative value (`worker/lib/class-nft.js` `holdingsFigure`) | count × an indicative collection figure | `nft_collection` | class-nft.js writes `{type: asset, class: nft_collection}`; class owner to adopt the contract shape |
| portfolio analysis, scenarios, report records (`worker/lib/portfolio-analysis.js`, `scenarios.js`, `report-record.js`) | derived figures | `portfolio` / `asset` | emit `{type, id}`; total value and aggregate risk are separate values (owner decision 2026-12-22); the payloads do not carry the quantity tags yet |
<!-- END GENERATED: inventory -->

### The protocol subject on `/api/score/{slug}`

`protocolSubjectForSlug(db, slug)` returns `{ subject_type: "protocol", subject_id: "prt_…" }` for a slug that has a current mapping from the #159 registry seed (`registry-seed.js` `crosswalkLegacy`). It returns `null` for an unmapped slug, and the legacy body then goes out unchanged, without a subject. It never guesses and never writes. `serveLegacyProtocol` (`worker/lib/legacy-additive.js`) adds it at serve time, so stored copies never hold it, and only to a score-shaped answer. It needs the slug and the database from the route in `worker/index.js`, which S03 owns; until that line lands, no answer carries it.

## Storage rule

Any table that stores a score, severity, rank, capitalization, TVL or confidence must carry `subject_type` and `subject_id` columns. `test/subject.mjs` selects tables by name (`score`, `rank`, `rating`, capitalization, FDV and TVL observations, risk snapshots) **and** by column (`score`, `severity`, `rank`, `cap_value`, `tvl_usd`, `market_cap`, `confidence`). It also checks that every `subject_type` CHECK constraint in `migrations/` uses only the types above or a key in `NON_SUBJECT_KEYS`. These are the only exceptions:

<!-- BEGIN GENERATED: schema_rule -->
| Table | Exception | Reason |
|---|---|---|
| `health_scores` | grandfathered | legacy 300–850 wallet scores keyed by `wallet` (an address column, not a subject reference) |
| `intel_events` | grandfathered | `defi_score` is a client-reported wallet index keyed by a hashed wallet |
| `intel_daily_aggregates` | grandfathered | daily sums of `intel_events.defi_score`; not per subject |
| `alert_rules` | grandfathered | keyed by a wallet even for price and protocol rules; #116 moves them to asset and protocol subjects |
| `watchlists` | grandfathered | free-text protocol / token items; #159 maps them to subjects |
| `rank_snapshots` | header | per-subject rows live in `rank_snapshot_rows`, which carries the subject columns |
| `risk_snapshots` | header | per-subject rows live in `risk_snapshot_items`, which carries the subject columns |
| `external_loss_event_sources` | not a score | `source_confidence` is the kind of source behind a loss figure, not a quantity |
| `registry_labels` | not a score | `confidence` is how sure an identifier label is, not a quantity |
| `registry_identifier_mappings` | not a score | `confidence` is how sure a provider-id mapping is, not a quantity |
| `registry_attributions` | not a score | `confidence` is how sure an operator or entity attribution is, not a quantity |
<!-- END GENERATED: schema_rule -->

A grandfathered table is listed in the inventory. The test fails if it is missing from there, or if it no longer exists.

## Compatibility

All changes are additive. `/api/wallet-score` and `/api/score/{slug}` keep their shapes, and the legacy scales stay as they are until the versioned endpoints planned in #112. No consumer may depend on the `subject` field before this contract is marked stable. Rollback is removing the field.

Payloads that today emit `subject: { type, id }` (snapshot items, overrides, portfolio analysis, scenarios, report records) move to the contract shape by **adding** `subject_type` and `subject_id` beside the old keys. `parseSubject` ignores the old keys, so an object carrying both validates. The old keys are dropped only after every reader (including `reviewer-api.js`) has moved.

## History

- 1.2.0: records the owner decisions of 22 December 2026: `protocol` is legacy only, and `portfolio` takes a total value and an aggregate risk as two separate values (#156).
- 1.1.0: `entity` is the canonical type for `ent_…` ids, and `issuer` becomes a deprecated input alias. `fx_pair` is documented as a non-subject key. `SUBJECT_QUESTIONS` gains `measure` and `binding`: every quantity is a #174 quantity key, `none`, or pending an owner decision (protocol, portfolio). Adds `validateQuantityPayload` (subject cross-check), `protocolSubjectForSlug`, a complete inventory, a stronger storage rule with explicit exceptions, and generated tables (#156).
- 1.0.0: first version (#156).
