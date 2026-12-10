# Data contract: quantities, units, labels, direction and horizon

Status: draft for review by risk research and product (#174). Machine form: [`worker/lib/quantity.js`](../../worker/lib/quantity.js). Tests: [`test/quantity.mjs`](../../test/quantity.mjs).

The product publishes several numbers that look alike and mean different things. This contract gives each one exactly one **quantity**, and gives each quantity its own field name, unit, label vocabulary, direction and horizon rule. No value in this document changes any number the API serves today.

## The five quantities

| Quantity (canonical field) | Answers | Value | Direction | Horizon | Label vocabulary |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `risk_severity` | How bad loss or impairment could be for this subject, per dimension or overall | Ordinal level | `higher_is_more_risk` (fixed, stated on every value) | **Required**: ISO-8601 duration or `point_in_time` | Low risk · Moderate risk · Elevated risk · High risk · Severe risk |
| `model_confidence` | How far the model's own evidence supports its output | Ordinal level | `higher_is_more_supported` | Not used | Low confidence · Medium confidence · High confidence |
| `coverage` | What share of required inputs was observed | Fraction 0–1 **with** `observed`, `required` and the list of `missing` inputs | `higher_is_more_observed` | Not used | fully observed · partly observed · nothing observed |
| `market_size` | Capitalization, TVL, floor-based indicative value | Currency amount ≥ 0, ISO 4217 code, `as_of` timestamp | none (size is not good or bad) | Not used; `as_of` required | none |
| `wallet_creditworthiness` | The existing wallet index | Integer 300–850 | `higher_is_more_creditworthy` | `point_in_time` | Excellent · Good · Fair · Poor (owned by `worker/lib/score.js`) |

Rules that apply to all five:

1. **No shared words.** No label string belongs to two quantities, nor to the wallet pillar tiers (Strong · Solid · Thin · Weak) or the absent-score label. The test enforces it case-insensitively.
2. **Subject binding.** `wallet_creditworthiness` is defined for subject type `wallet` only; `risk_severity`, `model_confidence` and `market_size` for `protocol` and `asset`; `coverage` for all. A quantity attached to a subject it is not defined for is rejected unless its state is `not_applicable`. The subject-type list is provisional until #110 publishes the subject-binding contract.
3. **States.** Every value is `present`, `withheld` (with a `reason_code`, and no level or value) or `not_applicable` (no value). A withheld severity may still travel next to a present coverage and a present market size.
4. **No bare `score`.** A new `/api/v1` payload may not contain a key named `score` holding a number; it must be an object carrying a `quantity` discriminator. Legacy endpoints keep their shapes (#180).
5. **Size is not safety.** No table or endpoint stores a severity and a market size in one value, or derives one from the other, unless the class model card (#186) says so explicitly. The validator rejects a severity value that carries `amount` or `currency`.

## Must not be compared with

| Quantity | Never compare with |
| :--- | :--- |
| `risk_severity` | `wallet_creditworthiness`, `market_size`, `coverage`, `model_confidence` |
| `model_confidence` | `risk_severity`, `coverage`, `wallet_creditworthiness`, `market_size` |
| `coverage` | `model_confidence`, `risk_severity`, `wallet_creditworthiness`, `market_size` |
| `market_size` | `risk_severity`, `model_confidence`, `wallet_creditworthiness` |
| `wallet_creditworthiness` | `risk_severity`, `market_size`, `model_confidence` |

## Every number the product emits today

Each is assigned exactly one quantity. "Conforms" says whether today's field already follows this contract; where it does not, the issue named resolves it. None of these values or shapes change in this contract.

| Id | Where | Scale | Quantity | Direction | Conforms |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `wallet_score` | `GET /api/wallet-score` → `score` | 300–850 | `wallet_creditworthiness` | higher = more creditworthy | yes |
| `wallet_coverage` | `GET /api/wallet-score` → `coverage` | 0–1 share of pillar weight observed | `coverage` | higher = more observed | yes — it is not model confidence |
| `wallet_pillars` | `GET /api/wallet-score` → `pillars.*.score` | 0–100 | `wallet_creditworthiness` (components) | higher = more creditworthy | yes |
| `protocol_safety_score` | `GET /api/score/{slug}` → `score` | 0–100 | `risk_severity` (legacy scale) | **higher = safer**, opposite to `risk_severity` | no — frozen by #180, published name "Protocol Safety Score" |
| `protocol_pillars` | `GET /api/score/{slug}` → `pillars.*` | 0–100 | `risk_severity` (components, legacy scale) | higher = safer | no — #180 |
| `rwa_asset_number` | `assets/js/rwa-asset-score.js` (browser) | 300–850 with letter grades | `risk_severity` | higher = safer | no — shares the wallet scale with different cut-offs and adds up to 130 points from TVL; #121, #190 |
| `protocol_tvl` | protocol score inputs | USD | `market_size` | none | yes |

## Published wording for the legacy protocol number

One name everywhere: **Protocol Safety Score**, 0–100, **higher means safer**, point in time. `api.md` and `methodology.md` use that name and state the direction; `test/quantity.mjs` pins it and fails if "risk score" is used for it again.

## Out of scope

Band cut-offs and abstention codes for asset risk (#178); legacy endpoint shapes (#180); visual treatment (#108); withholding the RWA number (#121); calibration of any level to outcomes (#118, #249). A severity level is an ordinal description, not a probability.
