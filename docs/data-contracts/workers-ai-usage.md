# Workers AI usage receipts and price book (#857)

Code: `worker/lib/ai-adapter.js` (receipts), `worker/lib/usage-pricebook.js` (rates, classification and the immutable revision registry), `worker/lib/usage-reconcile.js` (steps 1–4 of the protocol below) and `worker/lib/usage-economics.js` (cost model).
Tests: `test/ai-adapter.mjs`, `test/usage-ledger.mjs` and `test/usage-billing.mjs`. Ledger invariants: [`usage-ledger-invariants.md`](usage-ledger-invariants.md).
Default CI has no AI binding; every test uses a mock.

## Dated model and terms review (2026-12-16)

I read these pages through the session's network proxy on 2026-12-16; none of them showed a "last updated" date.

| Source | What it says | Effect here |
|---|---|---|
| developers.cloudflare.com/workers-ai/platform/pricing/ | Billing is in neurons: "$0.011 per 1,000 Neurons", with 10,000 neurons a day free. "Per-model unit-based pricing presented, but still billing in neurons in the back end." `@cf/openai/gpt-oss-120b`: $0.350 / $0.750 per M input / output tokens, 31,818 / 68,182 neurons per M. `@cf/openai/gpt-oss-20b`: $0.200 / $0.300, 18,182 / 27,273 neurons per M. | The synthetic rates in #857 equal today's published list rates. They are still used **as arithmetic only**; they are not a customer tariff. Neurons are recorded as vendor cost (`NEURONS_PER_M`) and never billed to users. |
| …/workers-ai/models/gpt-oss-120b/ and …/gpt-oss-20b/ | 128,000-token context; `max_tokens` defaults to 256; features listed are reasoning, function calling and batch; also an OpenAI-compatible `/v1/chat/completions`. The pages do **not** document the `usage` object or whether reasoning tokens are inside `completion_tokens`. | `reasoning_included: 'unknown'`. Billable reasoning can't be qualified, so every route stays `qualified: false`. |
| www.cloudflare.com/service-specific-terms-developer-platform/ | In the text I extracted, the Developer Platform terms have no Workers AI-specific section. The general terms make the customer responsible for third-party licence terms, including "machine learning models". "Cloudflare does not reference or use any Customer Content except as needed to provide the Services." | The model licence (open-weight gpt-oss) and its use terms need a legal read. That isn't done here. **Owner/legal action.** |

## Receipt cases

| Case | Recorded `status` | Charged |
|---|---|---|
| Finish `stop` with provider usage | `complete` | yes, on a qualified route only |
| Finish `length` | `truncated` | only if the output is accepted |
| Caller abort | `canceled` | no |
| Adapter timeout | `timed_out` | no |
| Binding error | `rejected` | no |
| Cache hit (no binding call) | `cached` | no |
| Earlier attempt of the same request | `retried` | no (vendor cost only) |
| No `usage` object | `missing_usage` | no |

An estimated count is never charged. A request is charged at most once across attempts and duplicate receipts.

## Input envelope

`inputEnvelope()` bounds input at one token per UTF-8 byte, plus template overhead. It feeds only the quote **maximum** (#860), never a charge. With the plan limits (6,000 input / 800 output tokens per task, `agent-plan.js`), the per-task maximum on 120b is 6,000 × 350 + 800 × 750 = 2,700,000 nano-USD (0.0027 USD) at list rate.

## Gross-to-invoice reconciliation protocol (for a later approved pilot)

1. For each run, collect the adapter receipts, provider usage counts (from the binding response) and the account's neuron usage for the same window.
2. Recompute neurons from the receipts using `NEURONS_PER_M`. Explain any difference above 1% before going further.
3. Price the qualified receipts with `priceRun`, then reserve and settle through `PayerLedger` (#858, #859).
4. Reconcile `journal` captures with the statement lines (#860). A difference freezes paid dispatch (`reconcile()`).

   Steps 1–4 run as `reconcileProvider()` in `usage-reconcile.js`, with six fixtures in `test/fixtures/usage-reconcile/cases.json`.
5. Rounding happens only at the statement line (`statement()`).
6. A route becomes `qualified: true` only after a dated pilot record shows (a) provider counts match receipts, (b) billable reasoning is known, (c) the output cap holds, and (d) rounding agrees. **Owner approval is required; this issue grants none.**

## Endpoints not tested here

These are nonbillable: the REST API, `/v1/chat/completions`, `/v1/responses` if offered, batch, streaming and function calling. Only the binding with non-streaming `messages` is modelled.
