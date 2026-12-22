# Independent oracle for the validation math (2026-12-18, DFS-20261218-S28)

Scope: #248, #249 and #251, plus #245 for one finding. Base revision: `main` @ `2e6340fa9b8c190610c297b01d6e43c9c2a98054`.

**Original S28 suite:** `node test/s28-validation-oracle.mjs` passed 24/24. See the [S07 follow-up](2026-12-21-s07-validation-repair.md) for the corrected probes and unchanged definition-owner questions. It is registered in `test/run.mjs` and `test/manifest.json`.

**Evidence record:** [`s28/evidence-records.json`](s28/evidence-records.json). Regenerate it with `node test/s28-validation-oracle.mjs --write`.

**Oracle:** [`validation/independent/s28/oracle.mjs`](../../validation/independent/s28/oracle.mjs).

> **Not a review.** This is AI verification from a separate workstream. It is not the independent or owner review that model promotion requires (#246, #176), and it promotes nothing. All inputs are synthetic and no network was used. No module under test was changed.

## Method

The oracle was written from the specifications:
- [`outcomes.md`](../models/outcomes.md)
- [`walk-forward.md`](../models/walk-forward.md)
- [`baseline-comparison.md`](../models/baseline-comparison.md)
- [`baselines.md`](../models/baselines.md)

Only the input and output shapes come from the code. Where an alternative algorithm exists, the oracle uses it:

| Quantity | Production | Oracle |
|---|---|---|
| Concordance | pairwise loop, ties ½ | Mann–Whitney rank-sum identity on mid-ranks |
| Spearman ρ | inline ranks + Pearson | mid-ranks + Pearson, written separately |
| Lead-time quartiles | 0-based linear interpolation | Hyndman–Fan type 7 on 1-based order statistics |
| Window peak (drawdown, depth) | backward rescan per point | monotone deque |
| Volatility s.d. | two-pass on archive reads | Welford single pass on raw deliveries |
| Cell attribution | inside the runner loop | separate decision × event sweep |

**Part 1: agreement.** Seeded random cases inside the domain where the spec is unambiguous. Production and oracle must agree exactly; any disagreement fails the suite.

**Part 2: divergences.** Targeted cases where production departs from the written spec. Each case is pinned to a committed record. A fix, or a new regression, changes the observed behaviour and fails the suite until the record is updated in the same PR.

## Part 1: executed agreement checks (all passed)

| # | Check | Inputs | Expected | Observed |
|---|---|---|---|---|
| 1 | concordance | 600 seeded panels of 2–41 rows; severities 0–5 (many ties); 15% abstentions; 30% events | identical to rank-sum, within 1e-12 | 600/600 identical |
| 2 | Spearman | 400 seeded pairs, n 3–39, integer ties | identical within 1e-12 (constant side: production 0, oracle null mapped to 0) | 400/400 |
| 3 | dedupe and warning metrics | 800 seeded cells: 1–4 subjects, ≤ 8 warnings and ≤ 2 events each, horizon 12–71 h, dedupe 0–30 h, archive end trimmed by up to 80 h | identical kept warnings; counts of events, warned, missed, late, warnings, false alarms and censored; lead-time min/p25/median/p75/max within 1e-9 | 800/800; every branch exercised |
| 4 | labelling | 400 seeded finite series each for peg (deviation 3%, minimum 0 or 6 h, gap limit ∞ or 4 h), drawdown (20%, window 6–53 h) and depth (40%, window 6–53 h) | identical event lists (start, end, max decline to 6 dp) | 400/400 for each labeller |
| 5 | volatility baseline | `validation/fixtures/baselines` scenarios size, volatility, liquidity and composite at `DECISION_TIME` | s.d. within 1e-10 for every ranked subject; ranks follow the oracle's order; each `insufficient_returns` abstention is below 24 returns | 236 subjects match; 0 rank or abstention conflicts |
| 6 | walk-forward cell attribution | `test/fixtures/walk-forward-data.mjs`, `baseSpec()`, fixture peg model (positive control) | events per stablecoin cell equal the oracle | equal in every cell of both folds |

**What this shows.** On clean inputs, the arithmetic of the #248 runner, the #249 metrics, the #251 comparison and the volatility baseline matches an independent implementation.

**What it does not show.**
- Calibration of any threshold.
- Behaviour on real archive exports, which do not exist yet (#245, #114).
- That the bootstrap interval has its stated coverage.

## Part 2: divergences and ambiguities

Severity is the oracle author's assessment for routing. Every row needs the owner's ruling.

| ID | Issue | Finding | Expected (spec) | Observed | Severity |
|---|---|---|---|---|---|
| S28-F01 | #249 | `warningMetrics` ignores `data_range.start`: an event that starts before coverage is counted as missed | censored at coverage start | events 2, missed 1 (oracle: events 1, missed 0, censored 1) | medium |
| S28-F02 | #249 | `labelPegLoss` reads a `null` price as a breach | a gap ends a breach and never starts one | at-par readings around a 30 h hole: 1 event (oracle 0) | high |
| S28-F03 | #249 | `labelDrawdown` reads a `null` price as a 100% decline | skipped | 100 → hole → 101: 1 event, `max_decline: 1` (oracle 0) | high |
| S28-F04 | #249 | `labelLiquidityShock`: a NaN depth not flagged `unavailable` poisons the window maximum and hides a real 90% fall | skipped like unavailable | 0 events (oracle 1). Not reachable through an admitted archive, which refuses NaN | low |
| S28-F05 | #248 | an event preceded only by abstentions is not attributed to the cell, so abstaining removes misses | event counts do not depend on abstention | model that abstains on the 4 later-failing subjects: fold 1 events 8 → **0** (oracle 8) | high |
| S28-F06 | #248 | `{severity: null, abstained: false}` is neither a warning nor an abstention | refused, or counted as an abstention | 480 decisions, 0 abstentions, 0 warnings | low |
| S28-F07 | #251 | `scorePanel` scores a decision whose horizon runs past the archive as a non-event | censored (excluded from concordance) | fold testing to day 115, horizon 14 d, data end day 119: 120 unresolved decisions scored as non-events | medium |
| S28-F08 | #251 | `compareToBaselines` checks `min_events` against event-labelled decision rows, before pairing | distinct events, on the paired set | 4 distinct events count as 44 and 12. Each "complete" cell has 1 paired distinct event against a minimum of 2. With `min_events: 10`, both cells are still complete | medium |
| S28-F09 | #248 | overlapping test windows across folds are accepted | disjoint, or refused unless declared | a 16-day overlap is accepted | low (no fold aggregation yet) |
| S28-F10 | #245 | `admit()` accepts `status: "observed"` with a `null` or absent value | an observed status requires a value; gaps are `unavailable` plus a reason | `admitted:observed:null` for both; NaN is refused | medium |
| S28-A01 | #249 | ambiguity: is a late warning with no later event a false alarm? | owner ruling | production: no, attached to the missed event (the oracle default follows this); literal reading: yes | — |
| S28-A02 | #249 | ambiguity: `labelPegLoss` defaults `max_gap_seconds` to ∞, so a 30-day hole does not end a breach | owner ruling; the gap limit should be a required parameter, pending baseline | 1 event (0 with an illustrative 1-day limit) | — |

**Chains that matter.**
- **S28-F10 → S28-F02/F03.** An archive entry marked `observed` with no value becomes a fabricated peg loss or a 100% drawdown in the outcome labels. A walk-forward report would then score a model against an event that did not happen.
- **S28-F05.** A model can improve its missed share by abstaining on the subjects it is least sure of. The rare-event module (#772, `risk-rare-event`) already treats an abstained event as a miss, so the two modules disagree.

**Relation to the 2026-12-16 residual probe** ([record](2026-12-16-validation.md)). None of these findings duplicates its 50 checks:
- Check 22 confirms that the comparison is paired. It does not test the minimum after pairing (S28-F08).
- Check 7 covers train/test overlap. It does not cover test/test overlap across folds (S28-F09).

## Limitations

- Every input is synthetic. No result says anything about a real asset, model or the product's accuracy.
- The oracle's author also read the production code, for its I/O shapes, before writing the oracle. The algorithms differ, but full independence would need a second author working from the specs alone.
- Distinct events in S28-F08 are inferred from distinct subjects, because each fixture subject has exactly one event.
- The bootstrap interval in `compareToBaselines` was checked only for determinism by its own suite. Its coverage was not tested, because that needs a simulation study with a known true difference. This is listed under research gaps below.
- The volatility check covers ranked subjects and `insufficient_returns` abstentions only. The stale and no-record abstention paths are not re-derived.

## Issue-level status for the ten assigned issues

Checked against `main` @ `2e6340fa`, the open PRs and every issue comment on 2026-12-18.

| Issue | Prior work on `main` | Open work by others | S28 action | Remaining |
|---|---|---|---|---|
| #168 scenarios | `test/cap-scenarios.mjs` 72/72, 9 skipped; `cap-scenarios-api` in the runner | session 09 claim; #707 (labels), #994 | none: claimed and active | NFT scenarios 4–5 need #172; mutation record is in the suite |
| #245 archive | `pit-archive.js`; `validation-archive` 45/45 | #909 (manifest, publication gate), #929 (retention), #930 | finding S28-F10 only, no edit (file is open in #909) | durable archive table (#114), first archive date, admin route (owner/S03) |
| #246 gates | `scripts/release-gates.mjs`; `release-contract` 95 passed | session 14 claim | not claimed: evaluator is owned. S28 records can feed gate 2 as producer evidence | residual 28 (tolerances after baseline, owner); 29 (`producer` field, proposal to S14) |
| #248 walk-forward | runner + view; `walk-forward` 26/26 | session 05 claim | **claimed (oracle slice)**: agreement checks 3 and 6; F05, F06, F09 | owner rulings on F05/F06/F09; real exports |
| #249 outcomes | `outcomes.mjs`; `outcomes` 38/38 | #899 (cohort) | **claimed (oracle slice)**: agreement checks 3–4; F01–F04, A01–A02 | owner rulings; real labelled events; two-rater agreement on real evidence |
| #250 robustness | `invariants.js`, `validation-stability` 24/24, `validation-class-robustness` | session 10 claim; #704 | none: claimed | tolerances after baseline |
| #251 baselines | `baselines.js`, `baseline-comparison.mjs`, bridge | sessions 10 and 05 | **claimed (oracle slice)**: agreement checks 1, 2 and 5; F07, F08 | owner rulings on F07/F08; real comparisons need #245 and #111 |
| #252 history | `history.js`, `model-history.js`; `validation-history` 32/32 | #670 (S08) | none: claimed | routes, migration slot, pages (S03/S11) |
| #253 peer comparison | `benchmark.js` and rehearsal; suites 35/35 and 23/23 | session 10 claim | none: claimed. No real-product evidence was collected or invented | peer selection, terms review, raters (owner/legal) |
| #254 objectives | `objectives.js`, `calibration-worksheet.js`, `health-baseline` | #909, #898 | none: in flight | production baseline window and objective values (owner) |

No issue is closed by this work. Each issue's acceptance criteria still need the owners' implementation and review.

## Engineering intelligence integration

The **Local AI Intelligence Master Register** is not in this repository. Session 18 noted the same in PR #986. No duplicate register was created. The deliverables map onto the repository's existing records:

| Register section | Where this session's output lives |
|---|---|
| Evidence Log | this record and `s28/evidence-records.json` (revision, inputs, expected, observed, limitation per finding) |
| Testing and Verification / Test Inventory | `test/manifest.json` row `s28-validation-oracle`, runner lane |
| Regression Library | Part 2 pins: each divergence fails the suite if it changes without a record update |
| Verification Oracles | `validation/independent/s28/oracle.mjs` |
| Coverage Intelligence | Part 1 table: what agrees; Limitations: what was not re-derived |
| Domain Intelligence | S28-F05 vs #772's "abstained event is a miss"; S28-F10 → F02/F03 chain |
| Research Gaps | bootstrap interval coverage (needs a simulation with a known effect); a second, code-blind oracle author; real archive exports |
| Agent Evaluations | not applicable: no agent behaviour was evaluated |

If the register exists outside the repository, these rows are ready to copy into it under their existing identifiers. This session cannot reach it.
