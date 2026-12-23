# Workers AI usage receipts and price book (#857)

`worker/lib/ai-adapter.js` records attempt receipts. `worker/lib/usage-pricebook.js` handles classification, exact pricing and the immutable revision registry. `worker/lib/usage-reconcile.js` compares provider rows with receipts and ledger captures. The fixture suite covers the adapter, pricing and billing invariants. [Ledger invariants](usage-ledger-invariants.md)

Default CI has no AI binding. The adapter tests use mocks.

## Dated model and terms review (2026-12-16)

This review records the pages as read on 2026-12-16. The Cloud network proxy returned HTTP 403 when rechecking them on 2026-12-22, so the published terms and rates could not be independently refreshed for this revision.

| Source | What it says | Effect here |
|---|---|---|
| [Cloudflare Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) | Wholesale billing was $0.011 per 1,000 neurons, with 10,000 free per day. 20b listed $0.20 / $0.30 and 18,182 / 27,273 neurons per million input / output tokens. 120b listed $0.35 / $0.75 and 31,818 / 68,182 neurons per million. | #857 uses those rates for synthetic arithmetic only. `NEURONS_PER_M` belongs to the provider cost record. Customer tariff and rounding are separate ledger inputs. |
| [gpt-oss-20b](https://developers.cloudflare.com/workers-ai/models/gpt-oss-20b/) and [gpt-oss-120b](https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/) | Both pages listed a 128,000-token context and a default `max_tokens` of 256. They listed reasoning, function calling, batch and OpenAI-compatible chat. The review found no definition of the usage fields, billable reasoning or cached input accounting. | Receipts record `reasoning_included` and `provider_cache_included` as `unknown`. All routes stay unqualified. |
| [Cloudflare Developer Platform terms](https://www.cloudflare.com/service-specific-terms-developer-platform/) | The reviewed text makes customers responsible for third-party licences, including machine learning models. It says Cloudflare uses customer content only as needed to provide the services. | The gpt-oss model licence and use terms remain pending owner and legal review. |

## Receipt cases

| Case | Recorded `status` | Charged |
|---|---|---|
| Finish `stop` with provider usage | `complete` | yes, on a qualified route only |
| Finish `length` | `truncated` | only if the output is accepted |
| Caller abort | `canceled` | no |
| Adapter timeout | `timed_out` | no |
| Binding error, unknown finish with usage, or reported output above the cap | `rejected` | no |
| Cache hit (no binding call) | `cached` | no |
| Earlier attempt of the same request | `retried` | no (vendor cost only) |
| Missing or invalid provider counters | `missing_usage` | no |

The receipt records model, API variant, logical request ID and attempt, start time, finish, counters and provenance, requested cap, input envelope, local cache status, rate revision, and agreement status. Local cache hits make zero binding calls and report no provider token counts. A provider match starts empty and reconciliation reports the evidence by request attempt.

Pricing considers only the latest attempt of each request. Identical redeliveries count once and conflicting copies of the final attempt make it ineligible. An estimated count is never charged. The `qualified_override` option supports synthetic arithmetic and legacy fixture receipts. Regular classification requires a qualified book entry and the supported binding variant.

## Input envelope

`inputEnvelope()` counts the UTF-8 bytes of the entire serialized input, including JSON structure, message roles and contents, system instructions, evidence, structured parts, tool metadata and requested cap when present. It adds a provisional template allowance of `16 × (message_count + 1) + 64`. The receipt retains the byte count, allowance and estimate without retaining the message contents. The formula is a fixture budget estimate. Both the provider chat template and its token accounting remain unverified.

The redacted binding fixture sends one user message, `Explain P-01 at −15%.`, with `max_tokens: 800`. The serialized input is 83 UTF-8 bytes and the allowance is 96, giving 179 estimated input tokens. For the separate plan limits in `agent-plan.js`, 6,000 input and 800 output tokens on 120b give a maximum of `6,000 × 350 + 800 × 750 = 2,700,000` nano-USD at the synthetic rate.

## Fixture verification (2026-12-22)

The rate revision is `synthetic-2026-12-15`. Fixture examples contain only invented request IDs, prompts and outputs. [Adapter fixtures](../../test/ai-adapter.mjs) · [Provider reconciliation rows](../../test/fixtures/usage-reconcile/cases.json) · [Billing checks](../../test/usage-billing.mjs)

| Redacted input | Expected | Observed under network guard |
|---|---|---|
| Three 20b responses with 2,000 input and 350 output tokens, plus one 120b response with 3,000 input and 450 output tokens | `3 × 505,000 + 1,387,500 = 2,902,500` nano-USD | `2,902,500` nano-USD (`0.0029025` USD) with the synthetic override and zero using default qualification |
| 20b response with finish `length` and 2,000 input / 800 output | Zero until the caller accepts the result | Zero before acceptance and 640,000 nano-USD in the acceptance fixture |
| Canceled, timed-out, rejected, local cache, internal retry and missing-usage fixtures | Zero customer debit for each | Zero for all six |
| 20b receipts for attempts 1 and 2 plus a redelivery of attempt 2 | Price attempt 2 once | 505,000 nano-USD for the request |
| Two synthetic jobs with seven provider rows, including one superseded attempt and one timed-out attempt | Report 365 vendor neurons independently of the customer totals | 365 neurons even after identical receipt and provider-row redelivery. Capture and recomputation agree at 14,512,500 and 1,800,000 nano-USD for the two jobs |
| Conflicting provider copies, wrong-model rows, invalid counters and a provider response for an estimated or missing receipt | Exclude unverified amounts and flag any unsupported capture | All fixture cases freeze paid dispatch. No provider export upgrades an estimate or missing-usage receipt into priced evidence |

## Gross-to-invoice reconciliation protocol (for a later approved pilot)

1. Take adapter receipts, row-level provider usage and aggregate account usage for the same account and UTC window. Match each provider row to a logical request and attempt. Keep provider-only and superseded attempts in the gross wholesale record.
2. Sum unique provider rows. Compare their neurons with the token-derived `NEURONS_PER_M` estimate, including rounding. Investigate differences above 1% and resolve missing or conflicting row identities before using the gross result. Compare the gross window total with account usage, then join free-tier allocation, credits, rounding and other invoice adjustments to the net provider invoice.
3. Recompute customer captures using only eligible, verified receipts and the immutable rate revision and tariff on each ledger job. Match receipt and provider model and counts. Refunds are separate compensating entries. Unsupported captures and accounting differences freeze paid dispatch.
4. Tie customer ledger captures and refunds to statement lines and verify statement-line rounding separately. `reconcileProvider()` implements the receipt/provider comparison and capture recomputation with mock rows. Account-to-invoice and statement tie-outs require separate evidence.
5. Owner approval and a dated pilot record are required before qualifying any route. The pilot must establish actual provider counts, billable reasoning and caching semantics, output cap behavior and rounding. This verification used no live calls or charges.

## Endpoints not tested here

These are nonbillable: the REST API, `/v1/chat/completions`, `/v1/responses` if offered, batch, streaming and function calling. Only the binding with non-streaming `messages` is modelled.
