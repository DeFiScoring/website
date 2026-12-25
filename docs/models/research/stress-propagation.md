# Research: rule-based stress propagation across dependency edges (#520)

**Status:** `specified`, `reference-case-passing` (2026-12-15, fixture-only). It is not `replay-evaluated`, so no `build-recommended` or `build-not-recommended` is stated. **Review:** not yet reviewed. Acceptance needs a risk-research reviewer and one engineer (owner action).

**What exists:**
- Prototype: [`scripts/validation/stress-propagation.mjs`](../../../scripts/validation/stress-propagation.mjs). It is offline, pure and deterministic, and uses exact decimals.
- Tests: [`test/stress-propagation.mjs`](../../../test/stress-propagation.mjs). Every fixture is synthetic.
- Input: the #517 as-of view (`graphAsOf` in [`worker/lib/dependency-graph.js`](../../../worker/lib/dependency-graph.js)).

**What does not exist:** no route, table or migration, and no user-facing output. Nothing here is a probability, a forecast or an expected loss.

## Question

The single-step templates (#231, #519) apply one shock to the holdings that rest directly on what failed. Does a bounded, rule-based propagation over typed dependency edges tell a reader more? It would show which subjects are reached, by which path and in what order. That question is answered by replay, which is blocked (see below). This page specifies the model and its reference case so the replay can be run once its inputs exist.

## Propagation specification

Stress is a fraction in [0, 1] of a subject's recorded exposure, treated as impaired under the stated rules. It is a scenario quantity, not a probability. It travels against the edge direction: for an edge `from → to` ("`from` relies on `to`"), stress at `to` can reach `from`. Only `current` edges are followed. Closed and disputed edges never are, as in the view.

Each edge kind has one rule with five fields. Every field is an **assumption** supplied by the caller, with a named `source`. The prototype sets no value.

| Field | Meaning |
|---|---|
| `transmission` | attenuation (damping): stress at `from` = stress at `to` × transmission, with 0 < t ≤ 1 |
| `threshold` | capacity: stress below it is absorbed, and nothing is transmitted |
| `delay` | whole steps added to the one step each hop takes |
| `feedback` | whether stress may re-enter a node already on the path (a cycle) |
| `requires_exposure` | whether the edge must carry a recorded exposure to transmit; without one, propagation stops and says `no_exposure` |

### Edge kinds, mechanisms and data availability

The data-availability tag below applies to each kind's inputs. `transmission`, `threshold` and `delay` are **assumed** for every kind: no observed transmission data exists. The `exposure` column states whether the amount resting on the edge is observed today.

| Edge kind | Mechanism | Exposure |
|---|---|---|
| `depends_on:bridge` | a bridge failure impairs the representations minted against it | observed (capitalization of the representation, #111) |
| `depends_on:custodian` | a custodian outage stops redemption of what it holds | observed where reserves are disclosed by custodian; otherwise unavailable |
| `depends_on:issuer` | an issuer default impairs its liabilities | observed (supply × price) |
| `depends_on:sequencer` | a sequencer halt stops movement on the network | observed (value settled on the network) |
| `depends_on:upstream_protocol` | a loss in a protocol a vault deposits into reaches the vault | observed where the vault discloses its allocation; otherwise unavailable |
| `depends_on:oracle` | a wrong price reaches positions valued by it | unavailable |
| `priced_by` | a stale or diverging feed misprices the subject (threshold from the #521 feed-age rule) | unavailable |
| `collateralised_by` | a discount on collateral impairs what it backs; in lending, forced sales | observed per scanned position only; market-wide unavailable (#509) |
| `governed_by` | a governance capture changes the subject's rules (delay from a recorded timelock, #506) | unavailable |
| `settles_on` | a network halt freezes what settles on it | observed (value settled on the network) |
| `wraps` | a wrapper inherits the impairment of what it wraps | observed (wrapper supply × ratio) |
| `receipt_of` | a receipt inherits the impairment of the deposit | observed |
| `bridged_from` | a bridged form inherits the impairment of its canonical asset | observed (#111) |
| `issued_by` | as `depends_on:issuer` (representation form of the same fact) | observed |
| `custodied_by` | as `depends_on:custodian` | observed where disclosed |

`EDGE_RULE_SPEC` in the prototype holds the same table, and the test checks that every kind in it appears here.

### Algorithm

1. Start at the shocked node with its stated stress at step 0.
2. Process arrivals in order of (step, depth, node, path). For each current edge into the node:
   - no rule → `no_rule`;
   - stress below the threshold → `below_threshold`;
   - no exposure where one is required → `no_exposure`;
   - re-entry into a node already on the path without feedback → `cycle_no_feedback`;
   - more hops than `max_depth` → `depth_bound`;
   - arrival after `max_steps` → `step_bound`.

   Otherwise the dependent receives `stress × transmission` at `step + 1 + delay`.
3. An arrival counts from the step it arrives. A stronger one still under way does not hide a weaker one that is already there. A dependent already reached passes stress on again only when it rises by at least `min_increment`. Otherwise the arrival is recorded and stops (`no_material_increase`, or `feedback_below_min_increment` on a cycle).

**Termination (tested).** Stress never exceeds 1 and each re-processing raises it by at least `min_increment`. So each node is processed at most `1 + ⌈1 / min_increment⌉` times, whatever the damping, and `max_depth` and `max_steps` bound the rest. The test runs a six-node complete graph in both directions with feedback on: each node is processed at most 21 times at `min_increment` 0.05.

### Result: a vector, not one number

| Field | Meaning |
|---|---|
| `directly_affected_value` | sum of exposure on subjects reached in one hop by any path, each subject once (largest exposure among the edges that reached it) |
| `indirectly_affected_value` | the same for subjects reached only in two hops or more |
| `subjects_reached` | count, excluding the shocked node |
| `steps_to_reach` | per subject, the earliest step |
| `subjects[].stress_level` | the highest stress that arrived |
| `liquidity_shortfall` | only where depth evidence exists: `max(0, forced exit − depth)` per subject. The forced exit is the largest `exposure × stress` over the links that reached it, each link's amount with its own stress; `null` with a reason when there is none, never 0 |
| `subjects[].paths`, `stopped[]`, `cycles[]` | the paths taken, where and why propagation stopped, and the cycles met |
| `termination` | event count and the bounds in force |

No field is a probability, and none is named expected loss. The result carries the note "A rule-based what-if under the stated transmission rules; not a forecast and not a probability."

## Deterministic reference case (synthetic)

The case is a chain of three mechanisms. All values are invented.

- `W` depends on bridge `B` (`depends_on:bridge`, exposure 1000).
- Lending deployment `L` is collateralised by `W` (exposure 800).
- Vault `V` depends on `L` (`depends_on:upstream_protocol`, exposure 500).

There are also three side edges:
- `X` depends on `B` with no exposure;
- `X2` depends on `B` through a disputed edge;
- `G` is `governed_by` `L`, and there is no rule for that kind.

Rules:

| Kind | transmission | threshold | delay |
|---|---|---|---|
| `depends_on:bridge` | 1 | 0.1 | 0 |
| `collateralised_by` | 0.5 | 0.2 | 1 |
| `depends_on:upstream_protocol` | 0.5 | 0.1 | 0 |

### Hand computation, shock B = 0.8

- **W.** 0.8 ≥ 0.1, so W receives 0.8 × 1 = 0.8 at step 0 + 1 + 0 = 1, at depth 1. Its value is 1000.
- **L.** 0.8 ≥ 0.2, so L receives 0.8 × 0.5 = 0.4 at step 1 + 1 + 1 = 3, at depth 2. Its value is 800.
- **V.** 0.4 ≥ 0.1, so V receives 0.4 × 0.5 = 0.2 at step 3 + 1 + 0 = 4, at depth 3. Its value is 500.
- **X** stops with `no_exposure`. **X2** is never followed. **G** stops with `no_rule`.
- **Vector.** Direct 1000; indirect 800 + 500 = 1300; 3 subjects reached; steps W 1, L 3, V 4.
- **Liquidity.** With depth evidence for W only (500): forced exit 1000 × 0.8 = 800, so the shortfall is 300. L and V are "not available".

Variants:
- **B = 0.05.** Both bridge edges absorb it (`below_threshold`): nothing is reached and the direct value is 0.
- **B = 0.3.** W 0.3, L 0.15, V 0.075.
- **B = 0.15.** W 0.15, which L absorbs at the 0.2 threshold.

**Damped cycle.** C → A ⇄ B with transmission 0.5 and feedback on:
- A receives 0.5 at step 1, and B receives 0.25 at step 2.
- The return to A at 0.125 is below 0.5 + 0.01, so it is absorbed.
- A's value is max(100, 40) = 100 and B's is 60.
- Without damping (transmission 1), the cycle stops after two events because feedback cannot raise stress by `min_increment`.

**Separate reference.** [`scripts/oracle/propagation_oracle.py`](../../../scripts/oracle/propagation_oracle.py) lists every path instead of keeping a queue. The test compares stress, first step, direct or indirect, value and forced exit with its frozen results on 80 graphs without cycles.

**Known limits:**
- With `min_increment` above 0, a subject's passed-on stress can be up to that much below the highest that arrived. The error can add up along a path.
- On a graph with cycles and `feedback` off, a weaker arrival that takes another route is not passed on, so a link that only that route could cross is not listed.
- A path cut at `max_depth` is listed in `stopped`, and a shorter, weaker path through the same subject is not tried again.

## Comparison with the two simpler alternatives

`compareMethods()` runs three methods on the same view:
1. **Single step**: what rests directly on the shocked node, with no rules. This is what the #519 templates do.
2. **Look-through exposure**: everything reachable through current edges, each subject once, with no attenuation or threshold.
3. **Propagation**: the rules above.

On the reference case:

| Method | Subjects reached | Value |
|---|---|---|
| single step | 2 (W, X) | 1000 |
| look-through exposure | 5 (W, X, L, V, G) | 2300 |
| propagation | 3 (W, L, V) | 2300 |

**Null result on the reference case.** Propagation adds no value over plain look-through here. It differs only in excluding subjects whose edges carry no exposure or no rule. What it adds is order, steps and stress levels, and whether that informs a reader is the replay question. A null result on replay is an acceptable outcome and will be recorded.

## Replay design (written before any replay is run)

- **Episodes.** Recorded dependency failures from the loss-event record (#507): bridge exploits, custodian or issuer halts, network halts and oracle failures, each with a dated start. **Blocked:** the record has no reviewed episodes yet, so none can be named. The minimum count is set once the record exists (the `replay_episodes_minimum` entry condition).
- **As-of rule.** Every input is read through the point-in-time archive (#245) as known at the episode start: the dependency view at that time, exposures with `as_of` at or before it, and depth with its own `as_of`. Anything recorded later is invisible. Inputs missing at that time make the episode `insufficient`, counted apart and never filled with 0.
- **Agreement measure.** For each episode, compare the set of subjects with a recorded impairment within the episode window against each method's reached set. Report three things:
  - precision and recall of the reached set;
  - the rank correlation between `steps_to_reach` and the recorded order of impairment;
  - for subjects with a recorded impairment size, the absolute difference from `exposure × stress`.

  Agreement is reported per method. There is no pooled score.
- **Sensitivity table** (per episode, before any conclusion):

  | Varied | Values |
  |---|---|
  | transmission, per kind | stated low, stated value, 1 |
  | threshold, per kind | 0, stated value, stated high |
  | delay | 0, stated value |
  | feedback | off, on |
  | max_depth | 1, 2, 3, 6 |
  | min_increment | 0.01, 0.05 |
  | exposure-required edges | required, not required |

- **Ablation.** Without thresholds, without delays and without damping (transmission 1). A component that does not change agreement on recorded episodes is removed.
- **Graph indices.** Test whether any whole-graph index (for example eigenvector centrality) adds agreement beyond dependent count and value on the same episodes. A negative result is recorded. Bayesian dependency models and min-cut analysis are not adopted, because no validation method is named for them.

## Compute measurement

These figures are synthetic and local. They were taken on 2026-12-15 on a 4-core container with Node 22, using random `collateralised_by` graphs with exposure on every edge, transmission 0.9, threshold 0.05, `max_depth` 6, `max_steps` 20 and `min_increment` 0.01.

| Edges | Nodes | View build (ms) | Propagation (ms) | Events |
|---|---|---|---|---|
| 99 | 33 | 16 | 3 | 32 |
| 996 | 331 | 20 | 12 | 282 |
| 9996 | 3251 | 161 | 5 | 65 |

At these sizes a run fits a Cloudflare-hosted job. No row for #202 is proposed.

Two limits remain. First, the queue is re-sorted on every event (quadratic), which is acceptable at these sizes and would need a heap above about 10^5 events. Second, the size of the graph the registry actually holds cannot be measured from the repository. `registry_dependency_edges` is a proposed table (#517) with no rows, and `registry_relationships` row counts live in production D1. Reading them is an owner action, and the measurement must be repeated at that size.

## Entry conditions for a build

`entryConditions()` evaluates these from repository artefacts. All are unmet on 2026-12-15.

| Check | Owning issue | State today |
|---|---|---|
| Every member of a published cohort has a current dependency edge with exposure | #517 | not measurable yet: no published cohort of edges |
| Share of current dependency edges with exposure ≥ a level set after baseline measurement | #517 | not measurable yet: level unset |
| Replay episodes ≥ a minimum set once the record exists | #507, #245 | not measurable yet |
| The protocol class track has passed its gate, for any mechanism that uses protocol parameters | #505 | not met |
| The #249 calibration rule is met before any likelihood is attached | #249 | not met |

## Blocked and owner items

- **Replay**, and the comparison on replay, are blocked by the loss-event record (#507) and the point-in-time archive (#245).
- **Registry-size compute** needs the stored edge table (S03 migration) and a production row count (owner).
- **Review** needs a risk-research reviewer and one engineer (owner).
