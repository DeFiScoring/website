## Unreleased — Class-model robustness, concentration, network profile and pilot cases (#704)

**Class-model robustness on all six classes (#250, #621)**

- Metamorphic relations for the native, protocol-token, NFT and derivative libraries (61 new relations: order, redelivery, point in time, unit, monotone, clock), beside the existing stablecoin, RWA and common-dimension sets. 24 findings were fixed at root cause and kept as named regressions in `known-findings.json`; the KNOWN register stays empty. Every fixture's `evaluate*()` output is byte-identical before and after.
- The #250 currency, outage and stale-quarantine families now run against all six class evaluators (`validation/fixtures/class-robustness/class-invariants.mjs`); where a family cannot apply, the test asserts why.
- Policy choice for review: when two protocol-token supply readings tie on the latest date, the smallest circulating figure is used.

**Decision packages for outside compute, code analysis and validation roles (#528, #510, #527)**

- Three undecided M3 rows in `docs/architecture/prerequisites.json` (`outside-cpu-batch-compute`, `outside-accelerator-compute`, `outside-analytical-store`); none blocks an M0–M2 issue.
- `docs/architecture/outside-compute.md`, `docs/decisions/deployment-code-analysis.md`, `docs/models/independent-validation.md`: options, evidence present or not obtained, proposals for the owner. Nothing is chosen.

**Shared concentration library and dated attribution (#513)**

- `worker/lib/concentration.js` (pure): top-n share, HHI, effective number, threshold count, Gini and normalized entropy. Each figure names its level (`address`, `operator`, `entity`) and its unattributed share, and is reported under two bounds (unattributed participants independent, or one entity). Attributions are dated, labelled and keyed with `holderKey`. An attribution that is expired, not current, of an excluded method, below the stated confidence floor or conflicting is left unattributed. No parameter is defaulted.
- `class-native.topShare` and `class-nft.holderConcentration` delegate to the library with identical outputs. `topNShare`, `operatorConcentration` and the look-through HHI are unchanged and shown equivalent on their fixtures. No expected value changed.
- Contract `docs/data-contracts/attribution.md`. The `registry_attributions` table and three entity kinds are requested from #200; this change adds no migration.
- Tests: section 8 of `test/common-dimensions.mjs` and a `#513` section in `test/lookthrough.mjs`.

**Network risk profile research draft (#514)**

- Draft card `docs/models/cards/research/network-profile.md` (`network-profile-risk@0.1.0-draft`; under `research/` because the S05-094 check admits only the six class issues at the top level): five-part frame, applicability matrix by mechanism, factor sources and the supported networks classified. Every threshold is null, so it abstains with `class_model_not_ready`, and no network receives a score, band or rank.
- `worker/lib/network-profile.js` (pure):
  - inheritance: a child is never better than its parent, and a withheld parent makes the child `insufficient`;
  - the single-sequencer flag;
  - `conflicting` for dated facts that disagree;
  - a deployment's dependency reading, with cycle and depth protection.
- No `network` subject type is added; that needs #156 via #200.
- Tests: a `#514` section in `test/class-native.mjs` with synthetic fixtures in `test/fixtures/network-profile/`.

**Lending liquidation specification and reference case (#509, #516)**

- New `docs/models/lending-liquidation.md`, a research specification. It
  covers scope, actors, inputs (each with its source contract, or "not
  collected today"), rules, metrics in #231 scenario wording, benchmark and
  evidence requirements, and entry preconditions.
- **Reference case (synthetic).** `validation/lib/liquidation-reference.js`
  runs three positions over two steps against a depth ladder, in exact
  rational arithmetic. Five scenarios cover: everything clears, depth runs
  out (bad debt 178.75 after a 50 reserve), oracle delay, unprofitable, and
  missing depth (`insufficient`, no number). Each is hand-computed in the doc.
- **Entry gates.** `advanced-model-entry.json` gains a `lending_liquidation`
  family (`gate_unmet`, venue unknown) with the six #509 entry conditions, all
  not met. It also gains a proposed, undecided #202 row,
  `position-level-lending-data`, and #509 becomes a consumer of the existing
  outside-compute row.
- `test/validation-advanced-entry.mjs`: 24 → 41 checks.

**Pilot-shaped validation cases with unknown inputs (#580)**

- **Cases.** `validation/fixtures/pilot/cases.mjs` holds 12 synthetic cases
  built from existing fixtures, because the owner's pilot list is not in the
  repository. Each states its source, as-of time, applicability (class model,
  or not applicable with the reason) and required inputs. An input that no
  fixture provides is `unknown` with a reason, never 0.
- **Runner.** `validation/lib/pilot.js` runs the stablecoin and RWA
  evaluators. It checks future-data exclusion, replay after restatement,
  duplicate on-chain logs, stale price, issuer grouping and the redemption
  queue. Each report line is labelled `synthetic` or `recorded`. Unknown
  cases are counted with the inputs named, and they enter no metric.
- **Finding, not changed.** The stablecoin evaluator counts every freeze
  event it is given, so logs must be deduplicated before evaluation.
- New `test/validation-pilot-cases.mjs`, 35 checks; registration is requested
  on #200. New `docs/validation/pilot-cases.md`.

**Walk-forward tail-risk block; explicit no-warning rule (#248, #511)**

- **Tail-risk block (#511).** `runWalkForward` takes an optional
  `tail_risk: { subjects, method, level, dataset?, params? }`. Each fold then
  carries a `walk-forward-tail/1` block per subject: horizon, level, method,
  sample size, exceedances, and the Kupiec and Christoffersen results from
  `exceedanceBacktest`. Short history abstains with the tail-risk reason,
  count and minimum, and carries no statistic. A fold reads nothing after its
  test end.
- **Unchanged bytes when off.** The report stays `walk-forward-report/1`, and
  `test/walk-forward.mjs` pins the fixture report's content hash and version
  from before the change.
- **`min_severity: Infinity` (#248 finding).** It is now refused with
  `invalid_spec` by `runWalkForward` and `reportVersion`, as are `-Infinity`
  and `NaN`. `null` is the documented form for a run that issues no warnings.
- `test/walk-forward.mjs`: 26 → 42 checks, all on synthetic data.

The same pilot suite also keeps main's archive-guard cases (`validation/lib/pilot-cases.js`). Both runners report in one `n/m passed` line.
