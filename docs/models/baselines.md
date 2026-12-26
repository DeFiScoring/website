# Baselines: liquidity, volatility, market cap (#251)

Status: draft. Functions and descriptors only.
- **Session 05 (#248 runner):** runs the baselines side by side with each class model and computes the paired comparison and its uncertainty interval.
- **#252:** publishes the results.
- **Register and cards:** `validation/baselines/registry.json` lists every version. Each current version has a card in `docs/models/cards/baselines/`. A baseline is offline only, so it has no row in the model registry (#176) and is never served.

Implementation: `validation/lib/baselines.js`. Pinned descriptors: `validation/baselines/descriptors.json`. Tests: `test/validation-baselines.mjs`.

> Fixture outputs are synthetic. They are not ratings, not performance figures, and support no conclusion about any real asset.

## Why baselines

A multi-factor rating earns its complexity only if it beats a single obvious number on the same universe, dates, outcomes and horizon. Each baseline is a registered, versioned "model" with the same abstention rules as a class model.

## Definitions (version 2)

| Baseline | Input (as of decision time) | Ordering, rank 1 = riskiest | Abstains when |
|---|---|---|---|
| `baseline.liquidity@2` | `depth_usd_2pct`: executable depth within 2% of mid, USD; freshness budget 2 days | lower depth is riskier | no record, gap (`unavailable`), stale, value not stored (hash-only licence), non-numeric, negative |
| `baseline.volatility@2` | `price_usd`: sample s.d. of daily log returns over 30 days ending at decision time; a return needs two consecutive daily observations, and gaps are not bridged | higher is riskier | latest price stale or missing; fewer than 80% of the window's returns |
| `baseline.market_cap@2` | `circulating_market_cap_usd`: exact decimal string from cap-math (#163, session 04/09), `circulating_market_cap` measure only, never `par_value` | lower cap is riskier | no record (missing supply), any cap-math status other than `computed` / `observed-zero` (e.g. `missing-fx`), stale, value not stored |

The window, trade size, budget and thresholds above are **fixture parameters pending baseline measurement**. They are not recommendations.

### Rules common to all three

- **Unit:** a value in another unit than the descriptor's is not used (`unit_mismatch`).
- **Several sources:** the latest time decides. If two sources give different values for that time, the baseline abstains (`conflicting_sources`). A gap from one source does not hide a value from another. For volatility the rule covers every day in the window, and each return uses two prices from one source.
- **Universe:** the archived membership on the decision date, via `cohortAsOf` (#245). It includes subjects that later delist. Subjects already ended are not in it.
- **As-of reads only:** reads go through `valueAt` / `observationsAsOf` with the caller's `onRead`, so the #248 look-ahead guard applies unchanged.
- **Abstention:** an abstaining subject is listed with its reason and is never ranked last. The output reports `counts.ranked + counts.abstained = counts.universe`.
- **Ties:** competition ranking (1, 1, 3), with a deterministic subject-id order.
- **Cap ordering:** uses the #163 `sortKey` layout, never a float.

## Output

```
{ baseline, version, descriptor_hash, decision_time, universe, direction,
  ranked: [{ subject_id, value, rank }], abstained: [{ subject_id, reason }],
  counts: { universe, ranked, abstained } }
```

## Versioning

Version 2 (December 2026) adds the unit and source rules above and refuses a negative depth. Version 1 ranked a negative depth as the riskiest. It also used one of two disagreeing sources without saying so. No report on real data used version 1.

`descriptor_hash` is the canonical hash of the descriptor. `descriptors.json` pins one hash per `id@version`, and the test fails if a descriptor changes without a new version. Changing a window, trade size, dataset or budget therefore creates a new baseline version. Earlier reports keep the version they used.

## Fixtures (`validation/fixtures/baselines/generate.mjs`)

60 synthetic subjects over 45 days, with a planted outcome per subject held outside the archive:

| Scenario | Planted rule | Expected |
|---|---|---|
| `size` | outcome follows −log cap | cap ρ > 0.8; others \|ρ\| < 0.3 |
| `volatility` | outcome follows true volatility | volatility ρ > 0.8; others \|ρ\| < 0.3 |
| `liquidity` | outcome follows −log depth | liquidity ρ > 0.8; others \|ρ\| < 0.3 |
| `composite` | outcome = z(vol) × z(−log cap) | every single baseline \|ρ\| < 0.3; the planted composite of the same as-of inputs ρ > 0.8 |

Every scenario also carries the same defects:
- missing supply (4 subjects);
- non-computed cap results (2);
- stale depth (2);
- a delisting before the decision date;
- a **planted leak**: a cap restatement ingested after the decision time that encodes the outcome. A read after its ingestion orders the outcome (ρ > 0.95). The as-of read cannot reach it.

ρ is Spearman over ranked subjects. It is used only to check the planted orderings, and it is not the comparison method. The paired comparison and its interval (for example, a bootstrap over subjects and time blocks) are set in the #248 report, before evaluation.

## Remaining #251 acceptance (not in this slice)

- Side-by-side reports per class and regime, with intervals. This is #248, session 05.
- The uncertainty method and the minimum sample stated in reports. This is set after baseline measurement.
- A `test/claims.mjs`-style check that no site copy claims outperformance a report does not show. To follow once reports exist.
