# Entry gates for advanced model families

Status: research draft (#516, parent #118). Table: [`advanced-model-entry.json`](advanced-model-entry.json), the source of truth; this page restates it. Checks: [`validation/lib/advanced-entry.js`](../../validation/lib/advanced-entry.js), test [`test/validation-advanced-entry.mjs`](../../test/validation-advanced-entry.mjs) (run with `node validation/run.mjs`).

**Rule.** No model family in this table may be built, prototyped for publication, named in a model card or registered as a model version until every one of its gates is met with an evidence link. A gate whose minimum is pending baseline measurement cannot be met. Unmeasured is unmet.

As of 2026-12-14, every family is either `gate_unmet` or `declined`. No gate is met, because every numeric minimum is still to be set after baseline measurement. This page builds, prototypes and recommends nothing.

## Rules that apply to every family

- Chronological evaluation only (walk-forward, #248); no random train/test split.
- No probability is shown outside the #249 calibration rule.
- Regime labels are inferred states, not facts, and enter validation only as frozen, versioned definitions (#248).
- Anomaly output is alerting support and never a rating.
- Attribution output is explanation, not cause.
- No model changes protocol or product parameters automatically; every change goes through model change control (#185).

## Gates

Every family that is not declined has one gate of each kind. A gate is `met` only when all of these hold:
- its minimum is set;
- it has a measured value and date;
- it has an evidence link.

Until then the gate is `not_measurable_yet` and names the issue that blocks it.

| Gate | Artifact that measures it | Issue |
| :--- | :--- | :--- |
| `archive_depth` | point-in-time archive (pit-archive/1), measured from its first archive date | #245 |
| `reviewed_events` | reviewed outcome events per class, outcome and horizon in the outcome ledger | #249 |
| `baseline_report` | a walk-forward report for the simpler model this family must beat, with the simple baselines attached | #248 (with #251) |
| `lineage_change_control` | lineage records and model change-control transitions in place for the family | #185 (with #175) |

## Families

| Family | Question it would answer | Target | Extends | State | Execution venue |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Regime-switching models | Does the market environment a subject sits in change how its other risk measures should be read? | inferred market state per class over the walk-forward calendar, used only as a frozen regime definition | #248 | `gate_unmet` (all four gates not measurable yet) | unknown |
| Copula and other tail-dependence models | Do holdings fall together in bad periods more than their ordinary correlation suggests? | joint tail loss across a portfolio's holdings at a stated horizon and level | #511 | `gate_unmet` (all four gates not measurable yet) | unknown |
| Survival (time-to-event) models | How long do subjects in a class go before a defined adverse outcome? | time to a versioned #249 outcome, with censoring at coverage start and end | #249 | `gate_unmet` (all four gates not measurable yet) | unknown |
| Gradient-boosted and other tree-based models | Does a learned combination of existing factors rank outcomes better than the published rule-based model? | ordinal severity against #249 outcomes, compared with the #251 baselines | #251 | `gate_unmet` (all four gates not measurable yet) | unknown |
| Anomaly detection | Is a subject's recent behaviour unusual enough to warrant a reviewer's attention? | alert for review only; never a rating input | #250 | `gate_unmet` (all four gates not measurable yet) | unknown |
| Bayesian evidence aggregation | How should sparse, unequal-quality evidence for one factor be combined with uncertainty kept explicit? | factor-level evidence state with an interval, inside the existing class cards | #177 | `gate_unmet` (all four gates not measurable yet) | unknown |
| Graph neural networks and deep sequence models | Do dependency-graph structure or long price sequences carry signal the simpler models miss? | ordinal severity against #249 outcomes, compared with the best simpler family that has met its gates | #517 | `gate_unmet` (all four gates not measurable yet) | unknown; see row `outside-compute-model-research` |
| Lending liquidation and bad-debt simulation with DEX depth | For a lending market, does a path-dependent replay of liquidations against available depth explain recorded shortfalls better than the single-step health-factor calculation? | shortfall, reserve drawdown, bad debt, liquidation delay and share not profitably liquidatable, as scenario results for a stated shock | #231 (research #509) | `gate_unmet` (all four gates not measurable yet, and ten #509 conditions not met; see [lending-liquidation.md](lending-liquidation.md) and [liquidation-cascade.md](research/liquidation-cascade.md)) | unknown; see rows `outside-compute-model-research` and `position-level-lending-data` |
| Reinforcement learning | None the product currently asks: no model may change protocol or product parameters automatically. | none | — | `declined` | not_applicable |

**Reinforcement learning is declined.** The rule that no model changes protocol or product parameters automatically leaves no target for a learned policy. A future issue must state a target before this row can be reopened.

## Outside compute

No family has a prototype, so no fit time or memory has been measured, and every venue reads `unknown`. Need for compute outside Cloudflare is proposed as one row for the consolidated register (#202), and position-level lending data (#509) as a second. Neither is added to the register here, and neither blocks an M0–M2 issue. The test validates each row against the register rules.

- `outside-compute-model-research` (undecided, earliest M3): Compute outside Cloudflare for fitting or scoring model families whose measured needs exceed Cloudflare-hosted jobs and offline tooling on a contributor machine. Without it: Research uses offline tooling on a contributor machine and the local runner (#529); families whose needs are unmeasured stay 'unknown' and none is built. #509 is recorded as a later consumer.
- `position-level-lending-data` (undecided, earliest M3, from #509): Per-borrower collateral and debt for each lending market in scope, from a source whose terms allow publishing results built on it. Without it: only the synthetic reference case runs, and the single-step calculation (#231) is unchanged.

## What the test enforces

- The committed table is complete and consistent.
- It fails on each fixture from the issue:
  - a gate marked met with no evidence link;
  - a gate marked met while its minimum is pending baseline measurement;
  - a family named in a model card with no row here.
- For lending liquidation, the four cascade-specific conditions from the [cascade specification](research/liquidation-cascade.md#entry-preconditions-passfail-all-not-met-as-of-2026-12-18) are additional to its original six: estimate sale impact with uncertainty (#177), estimate depth replenishment (#177), record all shared-collateral edges (#517), and exceed both deterministic baselines by a margin to be set after baseline measurement (#509, with #248 report). All are `not_met`; schema alone is not market-wide coverage. Common gates cannot override family-specific conditions. Every met additional condition requires evidence and a unique condition ID.
- Model cards, class parameter documents and registered model entries do not name a listed method unless that family is `gate_met`. Terms are matched per family (`method_terms`).
- The proposed outside-compute row passes the #202 register rules and blocks no M0–M2 issue.
- Rendered site copy claims no machine-learning or predictive capability.

**Recorded observation, not changed here.** The dashboard card label "New · AI-powered" in `dashboard/index.html` refers to the language-model narrative feature (see [ai-narrative-contract.md](ai-narrative-contract.md)). It is not a claim of a statistical or machine-learning risk model, and the site-copy check does not flag it. Whether that wording should change is a product-copy decision, which is outside this issue.

## Reviews

| Gate | Status | Date | By |
| :--- | :--- | :--- | :--- |
| M2 | pending | — | — |
| M3 | pending | — | — |
