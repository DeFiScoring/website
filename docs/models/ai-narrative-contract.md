# Generated-text (language-model) display contract (#181)

The language model is a narrator, not a scorer. This contract says what a generated value must carry, and how each state is shown. `worker/lib/ai-narrative.js` implements it and `test/ai-narrative.mjs` checks it without making a model call. `docs/ai-output-inventory.md` lists every place the rule applies.

Status: the library and its tests are in place. The four call sites are **not yet wired**; that change touches three handlers in `worker/handlers/` and is coordinated through #200. Until then the open defects in the inventory are live.

## 1. What every generated value carries
| Field | Meaning |
|---|---|
| `label` | Always `Generated text`. Shown next to the text. |
| `provider` | Who ran the model, e.g. `workers-ai`. Required. |
| `model` | Language-model identifier, e.g. the Workers AI model id. |
| `prompt_version` | Version of the prompt template. Changing the prompt changes this. |
| `as_of` | As-of of the deterministic data the text describes. Required and dated; distinct from `generated_at`. |
| `generated_at` | When this text was generated (not when it was served from cache). |
| `input_hash` | SHA-256 of the exact input sent to the model. |
| `input_truncated` | `true` when the model saw only part of the input. |
| `stripped` | Paths of model-originated numbers or classifications that were removed. |

Cache keys include `model` and `prompt_version` (`narrativeCacheKey`), so entries made under an earlier prompt are never served under a new one.

## 2. States
| State | When | `success` | What is shown |
|---|---|---|---|
| `available` | Output parsed and passed its shape check | true | The text, with the `Generated text` badge and provenance |
| `partial` | As available, but the input was truncated | true | The text, plus the statement "Generated from part of the input; the rest was not read." The statement is in the text block, not only a flag |
| `stale` | Served from cache past the documented age limit | true | The text, plus "Generated earlier and not refreshed; may not reflect current data." |
| `unavailable` | Model error, **timeout**, empty output, unparseable output, shape mismatch, no binding, contradicts the deterministic classification | **false** | "Generated text is unavailable" (or "timed out"). **Nothing is shown in its place**: no default profile, no placeholder number |
| `disabled` | Feature turned off | false | "Generated text is turned off." |

Timeouts are a distinct `unavailable` reason (`timeout`), so a timeout is not shown as an empty result and not retried silently into a default.

## 3. What generated text must never be
- **Not a score, grade, band or rating.** Model-originated numbers (`safetyScore`, sub-scores, `overallPortfolioScore`), classifications (`riskProfile`, `riskLevel`) and structured result fields (`overall`, `severity`, `dimensions`, `confidence_level`, `model_version`, `credit_score`) are removed by `stripScores` before display. Numbers in plain prose stay prose: nothing parses them into a field.
- **Never merged into a result.** `attachNarrative(result, envelope)` copies the deterministic result unchanged and puts the narrative only under `narrative` (state, reason, badge, note, text when shown, provenance). It refuses a result that already carries one. A timeout attaches as `unavailable` with no text.
- **Not reused downstream.** Generated text is excluded from ratings, rankings, exports, alerts and the quantity contract (#174).
- **Not styled as a score.** It is never placed in a score's visual style (score number, band colour, grade chip).
- **Not advice.** Project mentions in generated text are not recommendations or statements of suitability; the disclaimer applies.
- **Not built from scraped page text.** A model receives deterministic results as typed objects (#120), built by `narrativeContext`. A rated result passes its label from the risk-severity vocabulary. Any other result passes its state and reasons, with no label. No number is passed and nothing is averaged. Untyped input, an unknown state, a label outside the vocabulary or a duplicate module is refused.
- **Not a different classification.** `checkAgainstClassification` makes text `unavailable` (reason `contradicts_classification`, listing the labels) when it names a band label that no rated result carries. It does the same for the absent label "Not scored" when every result is rated. It bounds which labels the text may use; it cannot tell which module a label was attached to.

The deterministic fixture is `test/fixtures/ai-narrative-classification.json`: two rated modules, two withheld modules and a scraped-text string that must be refused. All checks use a stubbed binding and make no model call.

## 4. Relationship to the legacy score API (#180)
Generated text sits outside the legacy 300–850 score scale. It must not change any frozen legacy response field, and it adds none to the frozen shapes in `test/fixtures/legacy-api-shapes.json` (#367). Any new field it introduces is additive and goes through #200.
