# Validation residual checks: 50-item verification (2026-12-16)

Scope: #246, #248–#254, #511, #748, #772–#773, #793–#794, #801–#831.

Probe: `node scripts/verification/validation-probes.mjs [--root DIR] [--json]`.
Each check is one of two kinds:

- **traced**: every pattern must match a PASS line of the named suite. The suite runs under `DEFI_NET_GUARD=enforce`.
- **direct**: the probe calls the tree's own modules independently.

A check reports one of three statuses:

- **pass**
- **finding**: the tree runs the check, and it fails.
- **not_run**: the tree lacks the module or suite.

All evidence comes from synthetic fixtures. No live provider was called.

## Trees

| Tree | Contents | pass | finding | not_run |
|---|---|---|---|---|
| main | `origin/main` | 25 | 7 | 18 |
| risk branch | `claude/gallant-clarke-365o9k-risk`: main, the #907 residual patch and this batch's gap fixes | 42 | 3 | 5 |
| combined | risk branch + #899 (outcome cohort) + #909 (objectives) + #955 (#794 lending pilot) + #884 (#793 cost model), merged locally without conflicts | 47 | 3 | 0 |

The risk-branch and combined figures count check 50 as passing once this record is present. Before this record was written, the combined tree showed 46 pass and 4 findings.

## Changes made in this batch

- **#249 (checks 14–15).** `scripts/validation/outcomes.mjs` `warningMetrics` now returns `denominators`. Each rate names its numerator, its denominator (`events` for missed, `warnings` for false alarms) and the denominator's count. `test/outcomes.mjs` passes 38/38.
- **#772 (check 17).**
  - The rare-event pre-registration requires `calibration_rule` (equal-width bins, 2 to 100) inside its hashed body.
  - `registeredCalibration` calibrates only under that rule.
  - `decisionRecord` refuses a result whose rule hash differs: `calibration_rule_changed_after_registration`.
  - `test/risk-rare-event.mjs` passes 38/38.
- **#250 (check 27).** `validation/lib/invariants.js` adds `accountedRanking` and `checkShockMembership`. At every shock and magnitude, each cohort member is either ranked or abstains with reasons. A member that is missing, added or counted twice is a failure. `test/validation-stability.mjs` passes 24/24.
- **#794 (check 37), on #955's branch.** `runStudy` returns `masked_loss`. It gives visible losses, lower and upper bounds on loss-bearing positions per masking path, and the limits in words. The amount is `null` and the estimate is `not_estimable` or `bounded_by_observation`, never a point figure. `test/lending-pilot.mjs` passes 115/115. The contract doc is `docs/data-contracts/lending-pilot-fixtures.md` (C10).
- **#801–#831 residuals.** The #907 residual patch (`s14-risk-all.patch`) was applied unchanged after review. It covers rare-event, WTP, mobile study, rating stability, annex, explanation eval, research assistant, telemetry and surface parity. All 17 risk suites pass.
- **Check 50.** Each of the batch's `docs/validation/risk/*` records gained a "Limitations and unverified claims (2026-12-16 update)" section.

## Results

| n | Issues | Check | main | risk branch | combined | Evidence (combined tree) |
|---|---|---|---|---|---|---|
| 1 | #748 #772 | each validation cohort has a frozen definition | pass | pass | pass | outcome-cohort: "the sealed plan hash is stable and changes with any field"; risk-rare-event: "pre-registration is frozen and hashed"; risk-rare-event: "results from a trimmed cohort are refused against the frozen reg… |
| 2 | #748 | inclusion decisions are made without outcome labels | not_run | not_run | pass | outcome-cohort: "the plan registers every required field before predictions are first seen"; outcome-cohort: "registering after predictions were inspected is refused"; outcome-cohort: "a reviewer packet carries no pre… |
| 3 | #748 #794 | excluded cases keep their exclusion reasons | not_run | not_run | pass | outcome-cohort: "exclusion reasons are recorded per episode"; outcome-cohort: "every input episode appears exactly once"; lending-pilot: "#794 exclusions are reasoned: rights, unregistered source, window, deployment, … |
| 4 | #748 #249 | missing outcomes stay censored, not relabelled | pass | pass | pass | outcome-cohort: "unknown outcomes never contribute confirmed non-events (unresolved, censored, delisted, candidate, repaid with"; outcome-cohort: "a repaid position whose horizon runs past the data end is censored, no… |
| 5 | #748 | closed positions are retained in cohort accounting | not_run | not_run | pass | outcome-cohort: "repaid, closed, unscored, unresolved, censored and delisted episodes all survive ingestion"; outcome-cohort: "the ledger balances exactly: 18 = 5 excluded + 13 eligible; 13 = 4 event + 4 non_event + 5… |
| 6 | #748 #253 #794 | cohort membership can be reconstructed as of its freeze date | pass | pass | pass | outcome-cohort: "replay: rebuilding from the fixture reproduces the recorded cohort digest"; validation-benchmark-rehearsal: "hash: a restatement ingested after the freeze moves nothing"; validation-benchmark-rehearsa… |
| 7 | #248 #772 | train and evaluation periods do not overlap | pass | pass | pass | walk-forward: "an embargo shorter than the outcome horizon is refused"; walk-forward: "a test window inside the embargo is refused"; walk-forward: "a fit that reads past its fold's training end fails the run"; risk-ra… |
| 8 | #248 #511 #772 | time-series features use only information available at prediction time | pass | pass | pass | walk-forward: "through the as-of interface the leak is unreachable"; validation-tail-risk: "backtest: every decision is computed from its own as-of view (no look-ahead error thrown)"; risk-rare-event: "a feature known… |
| 9 | #251 #248 | supply corrections do not introduce look-ahead bias | pass | pass | pass | direct: a supply correction (a: 300 → 100) ingested after the decision leaves the decision-time ranking ["b","a"] unchanged and applies only from its ingestion ["a","b"] \|\| walk-forward: "a later restatement does not … |
| 10 | #248 #253 | delisted assets remain in survivorship checks | pass | pass | pass | walk-forward: "fold 1 includes the subjects that were later delisted, and counts them"; walk-forward: "a survivors-only run gives a visibly different result"; validation-benchmark: "frozen cohort includes the subject … |
| 11 | #248 | results are reported by class and regime | pass | pass | pass | walk-forward: "folds are listed with per-class and per-regime cells"; walk-forward: "both regimes occur in fold 1 (labels from data at decision time)"; walk-forward: "unfrozen regime definitions refuse to run" |
| 12 | #511 #248 | short histories follow the defined rule | pass | pass | pass | validation-tail-risk: "short history (30 returns): full-model methods abstain with their count and minimum"; validation-tail-risk: "short history with a peer prior: labelled fallback with low confidence, never 'assess… |
| 13 | #249 | warning events use a fixed outcome window | pass | pass | pass | outcomes: "peg_loss: has source, threshold, horizon, classes and exclusions"; outcomes: "a warning with no event inside the horizon is a false alarm"; outcomes: "every metric carries its horizon and data range" |
| 14 | #249 #772 | false-alarm rates name their denominator | finding | pass | pass | direct: warningMetrics names false_alarm_share = false_alarms/warnings (0.5 = 1/2) \|\| risk-rare-event: "an abstained event is a miss and rates use fixed denominators (#772 residual)" |
| 15 | #249 #772 | missed-event rates name their denominator | finding | pass | pass | direct: warningMetrics names missed_share = missed/events (0.5 = 1/2) \|\| risk-rare-event: "an abstained event is a miss and rates use fixed denominators (#772 residual)" |
| 16 | #249 #772 | lead time is measured the same way for every case | pass | pass | pass | outcomes: "a warning 3 days before an event gives a 72-hour lead"; outcomes: "a warning after the event starts counts as missed, not as a zero-lead success"; outcomes: "lead time is a distribution, not only a mean"; r… |
| 17 | #772 #248 | calibration rules are chosen before comparing challengers | not_run | pass | pass | direct: a registration without a calibration rule is refused; calibration runs under the registered 4 bins; a result under another rule is refused (true) \|\| outcome-cohort: "below the support rule (2 < 5 independent e… |
| 18 | #251 #511 | uncertainty intervals use the stated method | pass | pass | pass | baseline-comparison: "the interval states its method, level, resamples and seed"; baseline-comparison: "interval low ≤ point estimate ≤ high"; validation-tail-risk: "comparison with the realized-volatility baseline st… |
| 19 | #511 | Expected Shortfall states horizon and confidence level | pass | pass | pass | validation-tail-risk: "every emitted figure carries horizon, level, method, window and data range (14 figures)"; validation-tail-risk: "a figure without horizon or data range is rejected"; validation-tail-risk: "ES ≥ … |
| 20 | #511 | tail-risk exceedances are tested out of sample | pass | pass | pass | validation-tail-risk: "backtest: 400 one-step decisions scored, none abstained"; validation-tail-risk: "backtest: every decision is computed from its own as-of view (no look-ahead error thrown)"; validation-tail-risk:… |
| 21 | #511 | conditional-volatility candidates use the same return series | pass | pass | pass | direct: 7 assessed methods (realized_vol, ewma, historical, fhs_ewma, fhs_garch11, fhs_gjr_t, pot_gpd) emit 14 figures over 1 distinct (window, data range, horizon) combination(s): 1000\|{"from":"2020-10-27T00:00:00.00… |
| 22 | #251 #773 | model baselines use comparable coverage | pass | pass | pass | baseline-comparison: "model and baseline panels share subjects, dates and outcome labels"; baseline-comparison: "the comparison is paired: market-cap pairs exclude the two abstaining subjects"; baseline-comparison: "a… |
| 23 | #251 #511 | simple baselines stay available for challenger comparisons | pass | pass | pass | validation-baselines: "baseline.liquidity@1: descriptor hash matches the pinned entry (changing a window or trade size needs a new ve"; validation-baselines: "baseline.volatility@1: descriptor hash matches the pinned … |
| 24 | #250 | robustness tests include provider outage | pass | pass | pass | validation-stability: "outage: 4 inputs x 6 modes, no rating from fabricated or zero-substituted inputs, every output has a reason co"; validation-stability: "outage: the six modes are timeout, error, empty, malformed… |
| 25 | #250 | robustness tests include stale-data quarantine | pass | pass | pass | validation-stability: "quarantine: inputs excluded exactly past budget (age == budget still used), listed, coverage never rises, abst"; validation-stability: "quarantine: a model that keeps using aged inputs is caught" |
| 26 | #250 | cosmetic currency changes leave persisted risk unchanged | pass | pass | pass | validation-stability: "currency: severity, band, rank and snapshot hash identical across USD/EUR/JPY"; validation-stability: "currency: a model that converts an input by display FX is caught (fields named)"; currency:… |
| 27 | #250 | market shocks do not silently change cohort membership | finding | pass | pass | direct: across 55 shock points every one of 4 members is ranked or abstains with reasons (true); a ranking that drops abstainers is caught at 6 points (true) |
| 28 | #246 | release gates have measurable pass thresholds | finding | finding | finding | direct: 4/6 gates have an exact threshold; without a measured threshold: workflows ("tolerance unset until baseline"), restore_rehearsal ("frequency unset until baseline") \|\| release-contract: "every gate has a stage,… |
| 29 | #246 | each gate has a named evidence producer | finding | finding | finding | direct: GATE_POLICY has no producer field; gates with no producer feeding evidence: provenance (no snapshot producer on main yet); top25_reconciliation (no top-25 producer feeds the gate yet (first-cohort suite is syn… |
| 30 | #246 | each gate can fail on its own | pass | pass | pass | direct: from a passing bundle, emptying one gate's evidence blocks exactly that gate for 6/6 gates \|\| release-contract: "waiver: an expired waiver fails the gate"; release-contract: "flag off: gate is not applicable, … |
| 31 | #246 | gate calibration is documented before deployment | pass | pass | pass | the evaluation record states the calibration rule (gates 1–4 exact, 5–6 unset until a baseline): true; every gate in GATE_POLICY records its calibration and stage: true; no gate is wired into deploy (report-only) |
| 32 | #253 | peer-product claims use frozen, comparable features | pass | pass | pass | validation-benchmark: "frozen cohort: 30 subjects from the #245 fixture on day 15, with a manifest hash"; validation-benchmark: "re-running the protocol on the same frozen cohort and evidence reproduces the table hash… |
| 33 | #253 | unsubstantiated comparisons are blocked from publication | pass | pass | pass | validation-benchmark: "site copy (163 pages): no comparative claim without a linked comparison record"; validation-benchmark: "publication: no owner approval → internal_only"; validation-benchmark: "publication: omitt… |
| 34 | #254 | freshness targets derive from measured baselines | pass | pass | pass | validation-ops-metrics: "no new numeric service target without a linked baseline (486 files scanned)"; health-baseline: "thresholds are reported as in use and provisional, unchanged"; health-baseline: "a null or not_y… |
| 35 | #254 | service objectives are separate from model-accuracy claims | finding | finding | pass | direct: validation/lib/objectives.js (states met/missed/unknown/not_yet_set) defines no accuracy, precision or calibration metric: true \|\| health-baseline: "the objective's own on_miss applies: withhold makes the curr… |
| 36 | #793 | the cost model states traffic and retention assumptions | not_run | not_run | finding | traffic per profile (monthly requests and growth): true; retention period or stored GB per profile: false (no retention assumption, so storage cost is absent from the totals) |
| 37 | #794 | the historical cohort documents masked-loss limits | not_run | not_run | pass | direct: loss-bearing positions bounded 2–10, amount null, estimate not_estimable; contract doc has a masked-loss section: true \|\| lending-pilot: "#794 masked loss: no loss amount is inferred and the estimate is not_es… |
| 38 | #801 | completed use is distinguished from stated purchase intent | not_run | pass | pass | risk-wtp-study: "stated willingness, accepted scope, payment and renewal stay distinct"; risk-wtp-study: "a claimed payment without a dated record counts as intent, not behaviour (#801 residual)"; risk-wtp-study: "a p… |
| 39 | #802 | report retrieval is measured without collecting client holdings | not_run | pass | pass | risk-review-telemetry: "an address, balance field or free-text note is refused"; risk-review-telemetry: "holdings cannot ride in scope_hash, manifest_items or at (#802 residual)"; risk-review-telemetry: "ENS, Bitcoin … |
| 40 | #803 | independent consumers receive identical correction history | not_run | pass | pass | risk-reconstruction: "both consumers reconstruct the same current revisions in every delivery order (120 orders, #803 residual)"; risk-reconstruction: "a withdrawn revision restores the previous one and history is pre… |
| 41 | #804 | reviewers are independent of the evaluated explanation | not_run | pass | pass | risk-explanation-eval: "the rater packet hides arm, provider and cost under opaque ids (#804 residual)"; risk-explanation-eval: "a rating that carries the arm is refused as unblinded (#804 residual)"; risk-explanation… |
| 42 | #805 | comprehension tasks measure handoff, not only preference | not_run | pass | pass | risk-mobile-study: "four pairs reconstructing all six items pass"; risk-mobile-study: "the same person as analyst and reviewer does not count (#805 residual)"; risk-mobile-study: "item outcomes keep incorrect apart fr… |
| 43 | #806 | fallback is deterministic when AI is unavailable | not_run | pass | pass | risk-research-assistant: "unavailable AI falls back without failing the report"; risk-research-assistant: "a provider that never answers falls back to the template after the timeout (#806 residual)"; risk-research-ass… |
| 44 | #808 | annex conclusions do not alter the base report rating | not_run | pass | pass | risk-diligence-annex: "the annex never changes the base report claims (#808 residual)"; risk-diligence-annex: "an annex cannot overwrite a core field (#808 residual)"; risk-diligence-annex: "an annex dated after the r… |
| 45 | #830 | repeat-use evidence covers the full pilot period | not_run | pass | pass | risk-pilot-economics: "two teams in 3 of 4 eligible weeks with a self-initiated review pass"; risk-pilot-economics: "totals, eligible weeks, reminders, retrievals and unsuccessful attempts are preserved"; risk-pilot-e… |
| 46 | #831 | renewal economics use observed use and cost evidence | not_run | pass | pass | risk-pilot-economics: "cost per completed review (2000/40 = 50)"; risk-pilot-economics: "a missing material cost blocks margin claims"; risk-pilot-economics: "zero completions give an undefined unit cost"; risk-pilot-… |
| 47 | #824 | promotion cutoff sensitivity is measured across stated windows | not_run | pass | pass | risk-rating-stability: "the registration must state its data cutoff and sensitivity ranges (#824 residual)"; risk-rating-stability: "each sweep reports its cutoff and the score range across the registered sensitivity … |
| 48 | #825 | exit assumptions include operational delays | not_run | pass | pass | risk-exit-depth: "keeper outage → unconfirmed, missed cash deadline"; risk-exit-depth: "liveness delay → missed deadline, nothing usable"; risk-exit-depth: "uncertain completion (no confirmation) stays unconfirmed eve… |
| 49 | #826 | replays use only evidence available at the historical decision time | not_run | pass | pass | risk-as-known-replay: "as-known packet holds only records known by the decision time"; risk-as-known-replay: "an unavailable record leaves an unresolved interval"; risk-as-known-replay: "a changed input fails digest v… |
| 50 | all | validation reports state limitations and unverified claims | finding | finding | pass (with this record) | this record: 50 rows plus Limitations, Unverified claims and Owner-only sections |

## Limitations

- **Synthetic fixtures only.** Every figure is synthetic, including cohorts, events, ratings, participants, team-weeks, cost lines, venue delays and release bundles. A pass shows that the rule is enforced. It does not show that a model is accurate, calibrated or useful.
- **Unmerged dependencies.** Checks 2, 3, 5, 35, 36 and 37 depend on open PRs: #899, #909, #884 and #955. On main they are `not_run`. The combined tree is a local merge, not a reviewed integration.
- **Traced checks.** These rely on suite PASS-line text. A suite could keep a PASS label after its assertion has weakened; the direct probes guard checks 9, 14, 15, 17, 21, 27–30 and 35–37 against this.
- **Survivorship (check 10).** It is checked only where the caller supplies the decision-time universe. The rare-event registry reports `survivorship_unchecked` otherwise.
- **Independence (checks 40, 41, 49).** The independent-consumer and recreation checks were written by this session. Independence of authorship is not established.
- **#805 accessibility.** The 200% zoom and screen-reader announcement checks have not been run.

## Unverified claims

- No calibration, lead-time, false-alarm, tail-risk or baseline-comparison figure describes a real population or asset set.
- No challenger beats a simple baseline on observed data. The comparisons are mechanical.
- Peer-product claims (check 32) have a frozen protocol, but no peer product has been measured.
- Freshness targets (check 34) have no measured production baseline. New numeric targets stay blocked until one is linked.
- No willingness-to-pay figure, completed payment, repeat use, renewal or pilot cost line exists (#801, #830, #831).
- Explanation quality (#804) and comprehension handoff (#805) have no human ratings.
- The Workers AI arm of #806 is `unrun`.
- Masked losses (#794) are bounded in position counts only. No loss amount is estimated.
- The DS-18 depth buckets behind #825 are reconstructed and unconfirmed.

## Findings still open

- **Check 28 (#246).** The `workflows` gate ("tolerance unset until baseline") and the `restore_rehearsal` gate ("frequency unset until baseline") have no measured pass threshold. Each needs a measured baseline and an owner decision.
- **Check 29 (#246).** `GATE_POLICY` has no producer field. No producer emits evidence for `provenance`, `top25_reconciliation`, `control_plane`, `workflows` or `restore_rehearsal`; only `no_fabrication` has producers (6). The proposal is to add `producer: "<script or workflow>"` per gate, with each producer owned by the session that builds it.
- **Check 36 (#793, PR #884).** The cost profiles state traffic (`worker_requests`, `monthly_growth`) but no retention period or stored volume, so storage cost is absent from the totals. Proposed per-profile fields: `retention_days`, `d1_storage_gb`, `r2_storage_gb`, with the storage line priced in the total. The note goes to #884's owner. This batch did not edit that branch.

## Owner-only

- **#246.** Choose the `workflows` tolerance and the `restore_rehearsal` frequency once a baseline has been measured. Name a producer for each gate.
- **#772.** Sign the decision record, which is now `blocked_for_owner`. Approve any study on observed episodes.
- **#773.** Approve any study on real alert history.
- **#801, #830, #831.** Authorize contact, spending and the pilot. These decisions stay `deferred` until then.
- **#804, #805.** Recruit independent raters and participants.
- **#806.** Choose a provider and a `timeout_ms`. The Workers AI arm needs provider access, which this batch did not change.
- **#807.** Approve a live recovery rehearsal.
- **#808.** Approve external annex use, with independent sign-off.
- **#825.** Confirm the DS-18 bucket definitions.
- **#253 and #254.** Publication of any peer comparison or service objective needs owner approval. Production baselines require access that this batch did not use.
