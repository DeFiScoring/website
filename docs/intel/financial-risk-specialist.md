# Financial mathematics and risk specialist (INT-056)

`runFinancialRisk()` executes one named operation with inputs from a verified
release. Supply `operation`, `evidence_id`, `generation`, `budget_tokens` and an
INT-052 `rights(record, 'rag')` evaluator. Callers can also supply the held-out
set. The cited source range must be complete and contain a JSON object with
`schema: "intel-financial-risk-input/1"`, the matching `operation` and its
`inputs`. The excerpt digest binds the numeric values to the citation. A number
that a double cannot hold (an integer past 2^53, or one that would become zero
or infinite) is refused with `invalid_inputs`.

| Operation | Inputs and result |
|---|---|
| `ecl_12m_receipt` | Decimal text for `pd12`, `lgd`, `ead` and optional `eir`, plus `currency`, explicit `rounding` and optional `scale`. Returns exact end-of-year 12-month ECL rounded once, with the INT-043 receipt. |
| `var_historical` | `pnl`, `alpha`, `currency` and positive integer `horizon_days`. Returns the empirical quantile of losses. |
| `es_historical` | The same inputs, with fractional tail weighting. Returns the empirical tail mean as a loss. |
| `review_validation` | `report_hash` and `policy_hash`. Checks the result of an injected INT-048 gate for that exact pair. |

For historical risk, observations must use one currency and represent the same
horizon. P&L is positive for a profit and the result is positive for a loss.
The specialist carries the horizon through unchanged. INT-043 supplies method
assumptions, rounding and validation of numerical domains.

The specialist sends only the selected record through INT-052. It requires
the release verification flag, a matching excerpt digest, allowed lifecycle
state and retrieval rights. Held-out or truncated excerpts cannot be used.
Unknown methods, missing inputs and numerical errors yield a structured
`refused` result without a calculated value.

## Model validation

The optional synchronous `validationGate({ report_hash, policy_hash })` is a
trusted adapter. It looks up the exact report and policy and runs the INT-048
qualification gate. The specialist expects an `intel.qualification-gate/2`
decision with both hashes, literal approval and an empty blocker list.
`reviewable` refers to the confirmed report and policy. Model admission
and promotion remain with the independent review and change-control process.

`test/intel-model-validation.mjs` runs the specialist with the real gate of
`tools/intel/finance/validation-report.js`, on synthetic reports. No adapter is
wired in the repository, because no signed report of a real model exists, and
without one validation review refuses.
This module runs no inference and makes no claims about real counterparties.

## Verification

```bash
export DEFI_NET_GUARD=enforce
node --import ./test/lib/net-guard.mjs test/intel-financial-risk-specialist.mjs
node --import ./test/lib/net-guard.mjs test/intel-finmath.mjs
node --import ./test/lib/net-guard.mjs test/intel-numref.mjs
```

The specialist suite covers hand-computed ECL, VaR and ES cases, unsupported
methods, provenance and validation refusals. INT-054 scores the synthetic
numerical and refusal cases through a mock runtime. The resulting scores are
harness evidence only. The suite is deferred for runner registration.
