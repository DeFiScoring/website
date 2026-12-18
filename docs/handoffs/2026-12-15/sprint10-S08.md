# Sprint 10 handoff — S08: quantitative research, class models and validation

Date: 2026-12-15. Lane: S08 (Account C). Branch `claude/festive-shannon-bntnaa-s08q`, which contains PR #645 (head `ad800c8`) and should be reviewed after it.

**Standing limits held:**
- No financial observation was invented; every fixture is synthetic and labelled as such.
- No model was activated, and no threshold or `params.draft.json` value was changed.
- No predictive accuracy and no independent validation is claimed.
- `test/run.mjs`, `test/manifest.json`, `worker/index.js`, `migrations/` and `.github/` are untouched. Registrations and migrations are requested on #200.

## Pull requests and commits

| PR | Head | Content |
| :--- | :--- | :--- |
| #645 | `ad800c8` | #621: nine robustness findings fixed. Main merged in (`4d4edde`), and the trailing blank line that failed Source quality removed (`ad800c8`). |
| This branch (PR below) | see PR | Robustness relations for four more classes and invariant families on all six; #513 concentration library; #514 network profile; walk-forward tail block; #580 pilot cases; #509 liquidation spec; decision packages for #528, #510 and #527 |

| Commit | Content |
| :--- | :--- |
| `db6b1ee` | Decision packages: #528 register rows and record; #510; #527 |
| `386c01b` | #513 `worker/lib/concentration.js`, attribution contract; #514 network profile card and `worker/lib/network-profile.js` |
| `ab254ae` | Walk-forward tail-risk exceedance block; non-finite `min_severity` refused (#248, #511) |
| `e6b657e` | Pilot-shaped validation cases with unknown inputs (#580) |
| `58a47cc` | Lending liquidation spec, synthetic reference case, entry row (#509, #516) |
| `8f3cd95` | #516 proposed compute row mapped onto the #528 register rows |
| `eeab32c` | Class robustness: 61 new relations, 24 findings fixed, #250 families on all six evaluators |
| `ecc37ab` | Changelog |

## Model and dataset versions (unchanged unless noted)

**Class models:** all six are `*@0.1.0-draft` in `docs/models/classes/*/params.draft.json`, with every threshold null.
- They are `native-crypto-risk`, `protocol-token-risk`, `stablecoin-risk`, `rwa-risk`, `derivative-position-risk` and `nft-collection-risk`.
- Every gate is `not_started` ([gate-status.md](../../models/gate-status.md)), so every subject is withheld with `class_model_not_ready`.

**New:** `network-profile-risk@0.1.0-draft`, a research card with null thresholds.

**Harness, baselines and formats:**
- `walk-forward-report/1` (additive: the `tail_risk` block appears only when requested); `walk-forward-tail/1` (new); `HARNESS_VERSION` 0.1.0.
- `TAIL_RISK_VERSION` 0.1.0; `OUTCOMES_VERSION` 0.1.0-draft; `COMPARISON_VERSION` 0.1.0.
- Baselines `baseline.{liquidity,volatility,market_cap}@1`; `pit-archive/1`; `advanced-model-entry/1`.
- `compute-run-manifest/1` and `compute-result-envelope/1`; `pilot-report/1` (new).

**Datasets:** synthetic only.
- `test/fixtures/class-*`, `validation/fixtures/*`, the seeded walk-forward and GARCH series, `validation/fixtures/pilot/cases.mjs` (12 cases), and the liquidation reference case (exact rationals).
- No recorded dataset is committed.

## Commands and test counts

- `node test/run.mjs` on the integrated branch: **246/246 suites, 13,359/13,359 checks**.
- `node test/validation-pilot-cases.mjs`: 35/35 (not yet registered; see #200).
- `node test/validation-class-robustness.mjs`: 98/98 (was 26).
- `node test/walk-forward.mjs`: 42 (was 26).
- `node test/validation-advanced-entry.mjs`: 41 (was 22).
- `node test/common-dimensions.mjs`: 93, of which 32 are #513 checks.
- `node test/class-native.mjs`: 93 including 23 #514 checks; the separate branch counts are in the commit messages.
- `node test/prerequisites.mjs`: 30/30.
- `node scripts/compute/rehearsal.mjs`: the synthetic #529 rehearsal, under 1 ms per run and about 48 MB peak.
- `node validation/spikes/toolchain/compare.mjs`: the #530 spike.

## The 20 tasks

| # | Task | Issues | Status | Remaining acceptance |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Reconcile #645; verify the nine #621 regressions | #621 | **Done.** All nine hold on `ad800c8` (4 stablecoin, 3 RWA, 2 common); full suite green; Source quality fixed | Review and merge of #645 |
| 2 | Common dimensions | #177 | **Repo work done.** Six dimensions, ladder liquidity, reference features; robustness extended | Reviewer record ("risk research and one engineer"); `dimension_key` enum as a DB constraint (migration via #200) |
| 3 | Native and network profiles | #187, #514 | **Draft done.** Native: 14 relations, 6 findings fixed. #514: card, inheritance rule, applicability, synthetic tests | #187 Bitcoin-first decision (S15); `network` subject type (#156 via #200); first-25 cohort (#111); gate sign-off |
| 4 | Protocol tokens | #188 | **Draft done.** 14 relations; 5 findings fixed (point in time for every fact, tie-break, incident redelivery) | Gate sign-off; thresholds; #195 licences; review of the tie-break policy |
| 5 | Stablecoins | #189 | **Draft done** (#645 plus the stale-reason fix) | Face-value line in `worker/lib/defi.js` (owner: changes the wallet score); reserve-age limits; gate per peer group |
| 6 | RWA and evidence review | #190 | **Draft done.** NAV-age rounding fix; review procedure in `rwa-evidence-review.md` | Gate sign-off; import of `rwa-provenance.json` as curated evidence (#184) |
| 7 | Derivative, LST, LP, bridged | #191 | **Draft done.** 18 relations; 7 findings fixed (edge and supply redelivery, point in time) | `classifyYieldTokens` wiring or removal (owner); gate sign-off |
| 8 | NFT collections | #192 | **Draft done.** 15 relations; 4 findings fixed (duplicate holder, future data) | Holdings UI copy test (#106 owner); licensed sales and bid sources (#114) |
| 9 | Attribution and shared concentration | #513 | **Library and contract done**; two helpers delegate, three proven equivalent | `registry_attributions` migration and three entity kinds (#200, columns below) |
| 10 | Walk-forward | #248 | **Harness done**, now with a tail block; `min_severity: Infinity` fixed | First class-model run on recorded data; report artifacts referenced from the registry |
| 11 | Outcomes and metrics | #249 | **Functions done** (unchanged) | Real two-reviewer labelling; event ledger (#114) |
| 12 | Stability and robustness | #250 | **Done on all six evaluators.** 89 relations; currency, outage and stale families per class | Sensitivity table stored with a registered model version (needs a registered version) |
| 13 | Baselines | #251 | **Done** (unchanged) | Baselines in a real class-model walk-forward report |
| 14 | Peer-product comparison | #253 | **Protocol and rehearsal done** (unchanged) | Real two-rater run; terms reviews; owner publication approval |
| 15 | Tail risk and Expected Shortfall | #511 | **Done.** Exceedance tests now appear in the walk-forward report | Comparison on recorded data (needs #245, #249 and #248 inputs) |
| 16 | Lending liquidation; advanced entry | #509, #516 | **Spec and synthetic reference case done**; `lending_liquidation` entry `gate_unmet` | External participant review (#509); `position-level-lending-data` register row (#202); confirm the owners of two conditions (#195, #509) |
| 17 | Manifests, imports, toolchain | #529, #530 | **#529 contract, local runner and rehearsal on main; #530 record proposed** (option A) | #529: D1 migration and admin import route (#200, S03). #530: owner decision; `refresh_scores.py` unpinned `yaml` follows it |
| 18 | External compute, storage, code analysis | #528, #510 | **Packages done** (`outside-compute.md`, three register rows; `deployment-code-analysis.md`) | Owner decisions (through S15) |
| 19 | Independent validation by tier | #527 | **Package done** (`independent-validation.md`, with a quotable definition and the automated-versus-review table) | Owner decision; tiers from PR #670 |
| 20 | Pilot cases; epic gates | #580, #113, #118 | **12 pilot-shaped synthetic cases** (6 evaluated, 3 unknown, 3 not applicable). Epics: no class passes the gate; M1 validation items are partly met | Owner's real pilot list; register `validation-pilot-cases`; TVL `?? 0` decision; #113 M1 needs native and protocol-token gate passes; #118 M1 needs the six release gates |

### Epic gate reconciliation

**#113**
- M1 requires the native and protocol-token models to pass the gate for the first-25 cohort; both are `not_started`.
- The gate is enforced in code (`class-gate.js`), and every other subject is withheld with a reason.
- **Not met.** It is blocked by owner sign-off, thresholds, #195 licences and #146 budgets.

**#118**
- M1 has three parts:
  - the archive records every input (`pit-archive/1`: met on synthetic data);
  - the six release gates are automated (#246: open);
  - baseline measurement is running (#251 functions exist; not running on recorded data).
- **Partly met.**

## Requests on #200 (S03)

1. **SUITES line** (after `validation-history`):
   ```
     ["validation-pilot-cases", "pilot-shaped validation cases: future data, restatement, duplicate logs, stale price, issuer grouping, redemption queue; unknown inputs counted, excluded from metrics (#580; synthetic)"],
   ```
2. **`test/non-evm-coverage.mjs`** (#187) is in neither SUITES nor `test/manifest.json`. `test/dependency-graph.mjs` and `test/access-refusals-worker.mjs` are not classified in the manifest either.
3. **Migration slot: `registry_attributions` (#513).**
   - Columns:
     - `attribution_id` TEXT PRIMARY KEY
     - `network_id` TEXT NOT NULL
     - `participant` TEXT NOT NULL (`holderKey`)
     - `participant_kind` CHECK IN (`validator_key`, `pool_tag`, `operator_address`, `sequencer_address`)
     - `entity_id` TEXT NOT NULL
     - `level` CHECK IN (`operator`, `entity`)
     - `method` CHECK IN (`self_declared`, `source_declared`, `steward_reviewed`, `inferred`)
     - `confidence` CHECK IN (`low`, `medium`, `high`)
     - `source_id` TEXT NOT NULL
     - `source_ref` TEXT
     - `valid_from` TEXT NOT NULL
     - `valid_to` TEXT CHECK (`valid_to` IS NULL OR `valid_to` > `valid_from`)
     - `status` CHECK IN (`current`, `superseded`, `disputed`, `withdrawn`)
     - `superseded_by` TEXT, references the table; set if and only if superseded
     - `reviewed_by` TEXT (required for `steward_reviewed`)
     - `recorded_at` TEXT NOT NULL
   - Index on (`network_id`, `participant`, `level`, `valid_from`).
   - Add the entity kinds `staking_operator`, `mining_pool` and `sequencer_operator` to the registry kind check.
4. **#529:** a migration slot for the compute-run store and the admin import route, per `docs/data-contracts/compute-run.md`.
5. **#514:** a `network` subject type (#156) when the owner accepts the card.

## Review requirements

- **Policy choices made in the robustness fixes:**
  - The protocol-token supply tie-break uses the smallest circulating figure.
  - Two different records under one derivative edge id make the edge disputed.
  - Two supply rows for one subject leave it unresolved.
- **#580 TVL:** `worker/lib/protocols.js` `tvlUsd: Number(j.tvl ?? 0)` is unchanged. An owner decision of 2026-12-13 (`operating-metrics.md`) records the behaviour, while #580 asks for a missing state. The proposed change and its consumers are in `docs/validation/pilot-cases.md`, and the owner should settle which applies.
- **Freeze-log deduplication:** `evaluateStablecoin` counts every freeze event it receives. The pilot deduplicates upstream; who owns that for real ingestion is undecided.
- **Card location:** the network card is under `docs/models/cards/research/`, because check S05-094 admits only #187–#192 at the top level.

## Exact next actions

1. Get #645 reviewed and merged, then merge main into this branch, so its PR diff shows only the S08 commits.
2. S03 acts on the #200 requests above; then flip the pilot suite into SUITES.
3. Owner, through S15:
   - #528, #510, #527 and #530 decisions;
   - the #187 Bitcoin-first decision;
   - the TVL question;
   - the face-value line in `defi.js`.
4. Once a recorded #111 cohort snapshot and licensed inputs exist (#195), run the walk-forward harness with baselines and the tail block for the native and protocol-token models, and only then prepare gate artefacts.
