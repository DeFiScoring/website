# Analysis plans over a frozen portfolio

`compilePlan` returns an `analysis-plan/2` manifest containing one book, a sealed view hash, a membership version, an evidence cutoff, a scenario, a consent version and a policy revision. The Worker supplies the view and any reviewed evidence, entitlement context and field decisions. Real `portfolio-view/1` inputs are checked against their seal. Fixture runners can use compact view references.

| Selection | Work in the manifest |
| --- | --- |
| Included calculation | The selected deterministic calculations, such as a collateral shock or a comparison of risk models. Zero model calls. |
| One specialist | Exactly one selected specialist if its evidence and permissions are available. |
| Panel | One to three explicitly selected specialists. The editor is included only when requested and at least one specialist is eligible. It reads verified specialist outputs. |

Each hosted task repeats the portfolio and consent scope and records its readable fields, read-only tools, maximum input and output tokens, Cloudflare model ID, Worker binding revision, and hash of the prompt template. The binding revision identifies the application's message contract. The provider's weight revision is unavailable. Missing reviewed news rights, a mismatched or missing trace, and withheld governed fields appear in `unavailable` before quoting. A trade-flow trace must match the book, view and cutoff, and the runtime checks the pinned digest against the reconciled ledger.

`quoteAnalysisPlan` rechecks the current scope, permissions, evidence and deployed prompt before converting the selected tasks to line items. Optional token estimates must fit within the manifest limits. Without estimates, the quote uses the limits. The Worker can supply the immutable price book registry and an explicit clock to both the compiler and quote adapter. The selected rate revision and book digest are part of the manifest. The quote and the member's price acceptance carry the plan hash. A changed plan or a price revision that takes effect before quoting requires a fresh plan and quote. A plan that exceeds the allowance keeps the selected scope and offers the included calculation.

## Synthetic verification

| Case | Expected and observed result |
| --- | --- |
| $1,000 collateral at an 80% liquidation threshold, $700 debt, −15% collateral shock | Health factor `0.9714`, collateral deficit `$20.00`, zero model calls and no reservation. |
| Portfolio-only explanation | One portfolio specialist. |
| Portfolio, trade flow and source selected, editor requested, trace available, news rights missing | Three calls at most for portfolio, trade flow and editor. Source appears in `unavailable`. Each hosted task allows 6,000 input and 800 output tokens on `@cf/openai/gpt-oss-20b`. The maximum at the synthetic `synthetic-2026-12-15` list rates is 4,320,000 USD nano. [Manifest](analysis-plan-sample.json) |
| Rate revision changes before the user is quoted | The existing plan cannot be quoted. A newly compiled one-specialist plan at the doubled fixture rates has a list maximum of 2,880,000 USD nano. A mock run at tariff ×5 records the later revision and settles 5,050,000 USD nano for 2,000 input and 350 output tokens. |
| A quote accepted for one plan is presented with another plan under a fresh reservation key | The reservation is refused before any model call. |

The tests cover the compact and sealed portfolio revisions, field-policy changes, quote acceptance and reservation, and execution against a mock Workers AI binding. The payer ledger binds the account's plan decision to each reservation ([entitlements](entitlements.md)). No route starts a plan yet: that depends on the server-side account and evidence stores. Fixture rates and licences remain synthetic. [Plan tests](../../test/agent-plan.mjs) · [Orchestration tests](../../test/agent-orchestrator.mjs) · [Integration tests](../../test/integration-pi-s36.mjs)
