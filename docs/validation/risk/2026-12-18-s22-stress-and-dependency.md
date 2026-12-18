# Stress testing and dependency risk (#509, #511–#521): S22 verification and gap-fill record

- **Session:** DFS-20261218-S22. Claim: #200 comment 7826339758.
- **Base revision:** `main` `6e55342e`. Branch `claude/confident-heisenberg-wxnytc`.
- **Inputs:** synthetic only. No live source, RPC, paid dataset, outside compute, route, table, migration, binding or deploy.
- **Rule:** every figure is a scenario result for stated synthetic inputs. None is a forecast, a probability, an expected loss or a default probability.

## Suites run on `main` `6e55342e`

| Issue | Suite | Result | What it covers |
|---|---|---|---|
| #511 | `validation-tail-risk` | 47/47 | tail-risk candidates and the compute record (`docs/models/tail-risk-compute.json`) |
| #512 | `return-series` | 32/32 | quality flags; outage gaps not bridged; redenomination without an artificial return; `not_evaluated` never reported as passed |
| #515 | `reserve-ladder` | 33/33 | reserve ladder states and the redemption-run what-if |
| #516 | `validation-advanced-entry` | 22/22 | entry gates for the advanced families; cards and registry checked against the table |
| #517 → #518 | `dependency-graph` | 53/53 | edge store and as-of view (the explorer itself is in #700) |
| #519 | `scenarios` | 122/122 | `bridge_failure@1`, `issuer_unavailability@1`, `network_halt@1`, `price_shock@1`; composites count a shared leg once |
| #520 | `stress-propagation` | 28/28 | rule-based propagation; terminates on cycles |
| #521 | `dependency-profiles` | 44/44 | oracle and bridge profile functions |
| #509 (new) | `liquidation-cascade` | 52/52 (1 NOT RUN) | this session's gap-fill, below |
| #509 (#704 present) | `liquidation-cascade` with #704's reference on a scratch worktree | 54/54 (0 NOT RUN) | differential: R1–R5 plus 300 seeded single-market cases agree field by field |

## #509 gap-fill (implemented as research tooling)

Specification: [`docs/models/research/liquidation-cascade.md`](../../models/research/liquidation-cascade.md).

### Independent calculation

There are three independent sources for the expected values:
- **hand computation** of C1–C4 in the spec;
- **#704's published R1–R4 table**, reproduced with impact and replenishment at zero;
- **a Python oracle** (`scripts/oracle/liquidation_cascade_oracle.py`). It shares no code with the prototype. It tracks depth as units consumed rather than units left, and builds the isolated ablation from standalone runs. It follows S13's #987 conventions: stdlib `fractions`, seed `20261218`, and exact rationals equal after reduction.

**Oracle results.**
- Default run: 86 cases agree exactly. These are the fixtures, the #704 table, two envelopes and 40 seeded inputs, covering every `op` and including abstaining cases.
- Wider sweep (`ORACLE_RANDOM_PER_FN=300`): 509 cases agree exactly.

**Finding during the cross-check.** The oracle's envelope abstention reason counted the grid as 3^n, while the prototype counted the deduplicated grid. The deduplicated count is correct. The oracle was fixed and the spec states the deduplicated count.

### Mutation checks

Each mutation was applied by hand and reverted.

| Mutation | Checks failing |
|---|---|
| Marks ignore impact (`m_t = p_t`) | 7 of 54 |
| Replenishment refills a share of full capacity, not of the consumed depth | 3 of 54 |
| Queue ordered by market before health factor | 1 of 54 |

### Findings on synthetic fixtures

These are mechanisms, not evidence about any market:
- When markets share collateral, running them in isolation can overstate (C1: +18.75) or understate (C4: −136.25 bad debt) the joint result. Joint runs are required.
- Impact from the liquidations' own sales can create the whole shortfall (C2: 65.625 vs 0 without impact).
- Replenishing depth can raise bad debt (C3: 238.125 vs 228.75), because bonuses are paid on insolvent positions. The model is not monotone, so ranges state their grid basis.

## Research-only vs implemented, by issue

| Issue | Implemented (where) | Research-only or blocked | Waits on |
|---|---|---|---|
| #509 | #704 reference case (unmerged, `dirty`); S22 cascade prototype, oracle and suite (this PR) | replay on recorded episodes; `λ`, `ρ`, market-wide positions | #704 (S08), #245, #507, #248, #177, #195, #202 |
| #511 | compute record on main | walk-forward exceedance block (in #704); recorded-data comparison; production horizons | #704, #245/#248/#249, #176 (owner) |
| #512 | builder and flags on main | `seriesLineage` into #175; limit values | #930, owner `change_ref` |
| #513 | library, contract, three-keys fixture (in #704) | `registry_attributions` migration slot | #704, S03 |
| #515 | pure core on main (#835) | template listing; haircut and delay defaults; real disclosures | S03 handler, owner, S07 |
| #516 | family table on main | `lending_liquidation` row (in #704); CUSUM question from S16 | #704, owner |
| #518 | queries and explorer in #700 (`dirty`) | serving the routes | #700, S03 |
| #519 | templates on main (#902) | shock values | #113 (owner) |
| #520 | spec and prototype on main (#902); null result on the reference case | replay on history | #507, #245; owner review |
| #521 | profile cards and functions on main (#902) | card review | owner, #156, #186 |

## Research gaps

1. **No recorded episode data.** Nothing in this lane can be compared with outcomes until #507 loss events exist in the #245 archive.
2. **No depth collector for collateral assets** (#177). Market depth, impact and replenishment are synthetic everywhere.
3. **No market-wide position data.** Register row `position-level-lending-data` is proposed in #704, not filed on #202.
4. **Liquidation and propagation are not connected.** #520's `collateralised_by` rule has `transmission` as an assumption. The cascade could supply a scenario value for it, but the hand-off is not specified.
5. **Cross-asset impact and debt-asset depeg are not modelled.** Combining with #515's run template is not specified.
6. **#704 is the bottleneck** for #509, #511, #513 and #516. It has been `dirty` since 2026-12-15.

## Proposed verification tasks

| # | Task | Who |
|---|---|---|
| V1 | Recompute C1–C4 by hand from the spec. Confirm the three findings follow from the rules as written | risk research reviewer |
| V2 | When #704 merges, confirm the differential block runs (0 NOT RUN) on `main` | S08 or S03 |
| V3 | Add the `liquidation-cascade` SUITES line (`node test/liquidation-cascade.mjs`, count total, needs `python3` for the oracle block) and move the manifest lane from `deferred` to `runner` | S03 |
| V4 | Confirm the oracle tolerance policy (exact rationals equal after reduction), shared with #987 | S01 |
| V5 | Decide whether #704's reference adopts the `results[]` envelope, or keeps its flat object and the cascade remains the adapter | S08 and owner |
| V6 | Add the four cascade entry conditions to the `lending_liquidation` row once #704 lands | S08 or owner |
| V7 | Run `ORACLE_RANDOM_PER_FN=1000` once before any review sign-off | reviewer |
