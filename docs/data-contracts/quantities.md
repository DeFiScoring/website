# Data contract: quantities, units, labels, direction and horizon

Version: 1.3.0
Status: draft for review by risk research and product (#174). Machine form: [`worker/lib/quantity.js`](../../worker/lib/quantity.js). JSON Schema: [`schemas/quantity.schema.json`](schemas/quantity.schema.json). Tests: [`test/quantity.mjs`](../../test/quantity.mjs). Subjects: [`subjects.md`](subjects.md).

The product publishes several numbers that look alike and mean different things. This contract gives each one exactly one **quantity**. Each quantity has its own field name, unit, label vocabulary, direction and horizon rule. No value in this document changes any number the API serves today.

The three tables marked GENERATED, and the JSON Schema file, are rendered from `worker/lib/quantity.js` (`renderQuantityTables()`, `quantitySchema()`). `test/quantity.mjs` fails when any of them differs from the library; `node test/quantity.mjs --write` regenerates them.

## The five quantities

<!-- BEGIN GENERATED: quantities -->
| Quantity (canonical field) | Answers | Unit | Direction | Horizon | Subject types | Label vocabulary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `risk_severity` | How bad loss or impairment could be for this subject, per dimension or overall | severity level (ordinal, 5 levels) | `higher_is_more_risk`, stated on every present value | **Required**: ISO-8601 duration or `point_in_time` | `asset`, `deployment`, `protocol`, `portfolio` | Low risk · Moderate risk · Elevated risk · High risk · Severe risk |
| `model_confidence` | How far the model's own evidence supports its output | confidence level (ordinal, 3 levels) | `higher_is_more_supported`, stated on every present value | Not used: must be absent | `wallet`, `asset`, `deployment`, `protocol`, `nft_collection`, `portfolio` | Low confidence · Medium confidence · High confidence |
| `coverage` | What share of required inputs was observed | fraction of required inputs observed (0–1) | `higher_is_more_observed`, stated on every present value | Not used: must be absent | `wallet`, `asset`, `deployment`, `protocol`, `nft_collection`, `portfolio` | fully observed · partly observed · nothing observed |
| `market_size` | Capitalization, TVL or floor-based indicative value | currency amount (ISO 4217 code), number or exact decimal string | none (size is not good or bad); if stated, `none` | Not used: must be absent; `as_of` required instead | `asset`, `protocol`, `nft_collection`, `portfolio` | none |
| `wallet_creditworthiness` | The existing 300–850 wallet index | index points, integer 300–850 | `higher_is_more_creditworthy`, stated on every present value | `point_in_time`: may be stated, nothing else may | `wallet` | Excellent · Good · Fair · Poor |
<!-- END GENERATED: quantities -->

Rules that apply to all five:

1. **No shared words.** No label string belongs to two quantities. None is shared with the wallet pillar tiers (Strong · Solid · Thin · Weak), the absent-score label, the legacy protocol bands (green · yellow · red) or the browser RWA letter grades either. The test enforces it case-insensitively. One known clash is on record and may not grow: the browser RWA number's tier words (`assets/js/rwa-grade-bands.js` `TIERS`, the one table every browser RWA module calls since #523: Low Risk · Moderate Risk · Elevated Risk · High Risk) match four `risk_severity` labels while sitting on a 300–850 higher-is-safer scale. That number is non-conforming (`rwa_asset_number`), and #121 and #190 resolve it.
2. **Distinct units.** Each quantity has its own `unit`, and no two units are the same.
3. **Direction.** Every present value of a directional quantity states `direction`, equal to its quantity's direction word. The five direction words are distinct. `market_size` has no direction; a value may state `none` and nothing else.
4. **Horizon.** Each quantity has a `horizon_rule`:
   - `required` (`risk_severity`): an ISO-8601 duration or `point_in_time` on every present value.
   - `point_in_time` (`wallet_creditworthiness`): the horizon is fixed. A value may state `point_in_time` and nothing else.
   - `not_used` (the others): a value must not carry a horizon. A market size carries `as_of` instead.
5. **Subject binding.** Each quantity lists the subject types it is defined for (the table above). The subject types come from the [subject contract](subjects.md). A quantity attached to a subject it is not defined for is rejected, unless its state is `not_applicable`. With `requireSubject`, a payload's tagged values must also match the payload's own subject (see `validateQuantityPayload` in `subjects.md`).
6. **States.** Every value is `present`, `withheld` (with a `reason_code`, and no level or value) or `not_applicable` (no value). A withheld severity may still travel next to a present coverage and a present market size.
7. **No bare `score`.** A new `/api/v1` payload may not contain a key named `score` holding a number; it must be an object carrying a `quantity` discriminator. Legacy endpoints keep their shapes (#180).
8. **Size is not safety.** No table or endpoint stores a severity and a market size in one value, or derives one from the other, unless the class model card (#186) says so explicitly. The validator rejects a severity value that carries `amount` or `currency`. The test scans `migrations/` and fails on a table that has both a severity column and a market-size column.
9. **Exact money.** A market size `amount` is a non-negative number or an exact decimal string (the `cap-math.js` convention, for example `"125000000.50"`), with an ISO 4217 `currency` and an `as_of` timestamp.

### Owner decisions

Decided on 22 December 2026, in full in [`subjects.md`](subjects.md#owner-decisions).

- A **portfolio aggregate** is two separate values: a `market_size` total and an aggregate `risk_severity`. They are never combined.
- **Protocol** subjects keep only the legacy Protocol Safety Score, inventoried under `risk_severity` with its 0–100 legacy scale and its non-conforming `higher_is_safer` direction (inventory id `protocol_safety_score`). No conforming severity is published for a protocol; the type stays accepted for draft models.

## JSON Schema

[`schemas/quantity.schema.json`](schemas/quantity.schema.json) (JSON Schema 2020-12) describes one quantity value. It has one branch per quantity and state, and one `not_applicable` branch. On a present severity, `direction` (const `higher_is_more_risk`) and `horizon` (pattern) are required. `test/quantity.mjs` runs every accept and reject fixture through both the schema and `validateQuantity`, and requires the two to agree.

The schema cannot express the rules that compare two fields of one value. It lists them under `x-validator-only`: a coverage `observed` no greater than `required`, a `missing` list whose length is `required − observed` and that names each input once, and a value that is 1 or 0 only when the counts say so. For those, the validator rejects a value that the schema accepts, and the test checks that this happens only for those fixtures.

## Must not be compared with

<!-- BEGIN GENERATED: compare -->
| Quantity | Never compare with |
| :--- | :--- |
| `risk_severity` | `wallet_creditworthiness`, `market_size`, `coverage`, `model_confidence` |
| `model_confidence` | `risk_severity`, `coverage`, `wallet_creditworthiness`, `market_size` |
| `coverage` | `model_confidence`, `risk_severity`, `wallet_creditworthiness`, `market_size` |
| `market_size` | `risk_severity`, `model_confidence`, `wallet_creditworthiness`, `coverage` |
| `wallet_creditworthiness` | `risk_severity`, `market_size`, `model_confidence`, `coverage` |
<!-- END GENERATED: compare -->

## Every number the product emits today

Each number is assigned exactly one quantity. "Conforms" says whether today's field already follows this contract; where it does not, the issue named resolves it. A direction in bold runs opposite to its quantity's direction. None of these values or shapes change in this contract.

<!-- BEGIN GENERATED: inventory -->
| Id | Where | Scale | Quantity | Direction | Horizon | Conforms | Note |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `wallet_score` | GET /api/wallet-score → score | 300–850 integer | `wallet_creditworthiness` | `higher_is_more_creditworthy` | point_in_time | yes |  |
| `wallet_coverage` | GET /api/wallet-score → coverage | 0–1 fraction of pillar weight observed | `coverage` | `higher_is_more_observed` | — | yes | Share of weight observed; not model confidence. |
| `wallet_pillars` | GET /api/wallet-score → pillars.*.score | 0–100 per pillar | `wallet_creditworthiness` | `higher_is_more_creditworthy` | point_in_time | yes | Components of the wallet index; tier words (Strong/Solid/Thin/Weak) never reuse band words. |
| `protocol_safety_score` | GET /api/score/{slug} → score | 0–100 | `risk_severity` | **`higher_is_safer`**, not the quantity's `higher_is_more_risk` | point_in_time | no — resolved by #180, #119 | Legacy scale runs opposite to risk_severity (higher = safer). Published name is "Protocol Safety Score". Value and shape frozen by #180; asset risk moves to /api/v1. |
| `protocol_pillars` | GET /api/score/{slug} → pillars.* | 0–100 per pillar | `risk_severity` | **`higher_is_safer`**, not the quantity's `higher_is_more_risk` | point_in_time | no — resolved by #180 | Components of the Protocol Safety Score; same inverted direction. |
| `rwa_asset_number` | assets/js/rwa-asset-score.js (browser only) | 300–850 with letter grades | `risk_severity` | **`higher_is_safer`**, not the quantity's `higher_is_more_risk` | — | no — resolved by #121, #190 | Shares the wallet scale, uses different tier cut-offs, and adds up to 130 points from TVL — market size fused into risk. |
| `protocol_tvl` | GET /api/score/{slug} → tvl inputs | USD amount | `market_size` | `none` | — | yes |  |
| `health_score_legacy` | POST /api/health-score → score; stored in health_scores; read back by GET /api/health-score/{wallet}/history, GET /api/score-explanation, /badge/{wallet} and /card/{wallet} | 300–850 integer | `wallet_creditworthiness` | `higher_is_more_creditworthy` | point_in_time | yes | The same number as wallet_score since #173, with its `model`. Rows stored before then came from an older four-pillar arithmetic and have no model. |
| `intel_defi_score` | POST /api/intel/event → intel_events.defi_score; GET /api/intel/summary → avg_defi_score | 300–850 integer, client-reported, range-checked only | `wallet_creditworthiness` | `higher_is_more_creditworthy` | point_in_time | yes | A wallet index as reported by the browser, keyed by a hashed wallet; the average is a statistic of reported indices, not a new quantity. |
| `v1_circulating_market_cap` | GET /api/v1/rankings/{cohort} and /api/v1 capitalization → circulating_market_cap {value, unit} | USD, exact decimal string | `market_size` | `none` | — | no — resolved by #166 | A market size, but the object carries no `quantity` tag and its as-of is the snapshot time, not a field of the value. |
| `v1_fully_diluted_valuation` | GET /api/v1 capitalization → fully_diluted_valuation {value, unit, effective_at} | currency amount, exact decimal string | `market_size` | `none` | — | no — resolved by #166 | A market size with its own as-of (effective_at); no `quantity` tag. |
| `v1_rank` | GET /api/v1/rankings/{cohort} → rank, previous_rank | ordinal position, 1 = largest | `market_size` | `none` | — | yes | An ordering by circulating market cap. It is derived from market_size, carries no amount, and a better rank is larger, not safer. |
| `snapshot_item_severity` | risk_snapshot_items.item_json → overall and dimensions[].severity (GET /api/v1/snapshots/…) | severity level per model version (#178) | `risk_severity` | `higher_is_more_risk` | per model version | no — resolved by #179 | The public reads add the `quantity` tag to each value, beside its direction and horizon. The state is on the item, not on the value. |
| `v1_rating_value` | GET /api/v1/ratings, /api/v1/assets/{id}/evidence, /api/v1/assets/{id}/peers and /api/v1/compare → value of a rating; dimensions[].value in a comparison | 0–100 severity index of one model version, with its band | `risk_severity` | `higher_is_more_risk` | per model version, on every value | yes | The published severity of the snapshot item. `quantity`, `direction` and `horizon` travel with every figure; a withheld rating has a null value and a reason. |
| `dimension_severity` | dimension_values.severity (migrations/0020_risk_lineage.sql) | integer severity index per dimension (scale per model version) | `risk_severity` | `higher_is_more_risk` | required (NOT NULL column) | yes | The table pins direction = higher_is_more_risk and a non-null horizon. |
| `evaluation_confidence_level` | model_evaluations.confidence_level (migrations/0020_risk_lineage.sql) | Low / Medium / High confidence | `model_confidence` | `higher_is_more_supported` | — | yes |  |
| `evaluation_coverage` | model_evaluations.coverage_json (migrations/0020_risk_lineage.sql) | 0–1 with observed, required and missing | `coverage` | `higher_is_more_observed` | — | yes |  |
| `override_min_severity` | risk_overrides.min_severity (migrations/0034_risk_overrides.sql) | 0–100 severity index floor for one dimension | `risk_severity` | `higher_is_more_risk` | that of the capped dimension | yes | A floor on a dimension severity, not a separate number. |
| `nft_indicative_value` | worker/lib/class-nft.js holdingsFigure → value (count × an indicative collection figure) | currency amount, indicative, collection-level | `market_size` | `none` | — | no — resolved by #172 | A market size with no currency or as-of field and no `quantity` tag; class-nft.js labels it "Indicative, collection-level". Its subject is the collection, which class-nft.js writes as {type: asset, class: nft_collection}. |
| `snapshot_item_coverage` | risk_snapshot_items.item_json → coverage {value, sources, history_days} (GET /api/v1/snapshots/{id}/items/…) | 0–1 fraction, null when withheld before evaluation | `coverage` | `higher_is_more_observed` | — | no — resolved by #175, #179 | Share of required inputs observed for the published item. Unlike evaluation_coverage it does not carry observed, required and missing, and it has no `quantity` tag. |
| `v1_coverage_entity_ratio` | GET /api/v1/coverage → metrics[entity\|entity_catalogued].ratio (coverage_metrics) | 0–1 fraction of subjects (ranked / eligible or catalogued) | `coverage` | `higher_is_more_observed` | — | no — resolved by #167, #174 | Catalogue coverage of a ranking cohort: a share of subjects, not of one subject's required inputs. It must never be read as model confidence or as a risk signal. It has no `quantity` tag. |
| `v1_coverage_cap_weighted_ratio` | GET /api/v1/coverage → metrics[cap_weighted] (coverage_metrics) | sum of published caps / a stated reference total (fraction), with the reference source | `market_size` | `none` | — | no — resolved by #167, #174 | A ratio of two market sizes; meaningful only with its named reference, and never a share of "the market" without one. It has no `quantity` tag. |
<!-- END GENERATED: inventory -->

`ingest_staging.quantity` (`migrations/0026_ingest_staging.sql`, #144) is an unrelated column name. Its values (`spot_price_usd`, `tvl_usd`, …) name staged observations. They are not quantities in this contract.

## Published wording for the legacy protocol number

One name everywhere: **Protocol Safety Score**, 0–100, **higher means safer**, point in time. `api.md` and `methodology.md` use that name and state the direction; `test/quantity.mjs` pins it and fails if "risk score" is used for it again.

## Browser scorers

[`browser-scorers.json`](browser-scorers.json) lists every browser module that turns a number into a grade, tier, band or colour, with its scale, direction, quantity and registered model (#523). `node scripts/browser-scorers.mjs --check` compares it with the code.

## Out of scope

Band cut-offs and abstention codes for asset risk (#178); legacy endpoint shapes (#180); visual treatment (#108); withholding the RWA number (#121); calibration of any level to outcomes (#118, #249). A severity level is an ordinal description, not a probability.

## History

- 1.3.0: a coverage names each missing input once, and its value is 1 only when every required input was observed and 0 only when none was. A weighted value between those ends may still differ from `observed ÷ required`. An `as_of` is a day that exists, and a horizon is longer than zero.
- 1.2.0: `risk_severity` and `market_size` accept a `portfolio` subject, as two separate values (owner decision of 22 December 2026, #156).
- 1.1.0: each quantity gains `unit` and `horizon_rule`. `direction` is required on every present value of a directional quantity, not only on severity. The wallet index accepts `horizon: point_in_time` and no other horizon, matching this document and the model registry. A market size amount may be an exact decimal string. Subject types are the full #156 list, with `deployment` and `nft_collection` bound and `portfolio` pending. Adds the opt-in subject cross-check, the JSON Schema, generated tables, a wider inventory, and the size-and-severity migration scan.
- 1.0.0: first version (#174).
