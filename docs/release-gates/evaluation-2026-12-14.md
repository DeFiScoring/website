# Release gates (#246): evaluation at `df2de95`, 2026-12-14

Evaluator: `scripts/release-gates.mjs` (deterministic, non-AI, #101). Candidate artifact: `scripts/candidate-gates.mjs` emits `release-gate-artifact/1` for the checked-out commit. Prepared by S15 for S02 (evidence verdict) and S03 (CI placement).

## Verdict

**The M1 exit condition is not met.** Gates 1–4 are not evaluated on real M1 evidence: gates 1 and 3 have no producer on main, and gate 4 has no route-inventory evidence. Gate 5 passes in one engine on demo fixtures. Gate 6 has a fixture-only rehearsal of a rank snapshot, not of a model with its snapshot. The candidate artifact for `df2de95` is `fail`, and it fails closed for the reasons listed under each gate.

| Gate | Source of truth | Status at `df2de95` | Evidence used | What is missing | Owner |
|---|---|---|---|---|---|
| 1 Provenance | #112 | **not evaluated.** `risk_snapshots` is off on main (`test/fixtures/release-candidates/required.json`) | `test/rank-snapshot.mjs`, `test/read-api-v1-caps.mjs` exercise snapshot provenance on synthetic data, but neither emits gate evidence | A producer that writes `gates.provenance` from the snapshot store/read API, then flip the flag in `required.json` | S07/S08 (producer), S02 (verdict) |
| 2 No fabrication | #250, #119–#124 | **pass**, 16 gate cases across wallet, NFT and RWA/export from 6 producers (`node test/release-candidates.mjs`, 82/82) | In-repo modules at HEAD, stubbed upstreams | Protocol and asset paths, and the `conflicting` and `stale` conditions for every subject type (M2 per #246 sequencing). S04/S06 outage fixtures beyond these producers are not yet feeding the bundle | S04/S06 |
| 3 Top-25 reconciliation | #111 | **not evaluated.** `top25_ranking` is off | `test/first-cohort.mjs` checks on synthetic data that ranked rows reconcile with the observations they cite | Gate evidence (`rows[]` with price, supply and capitalization, each with source and time, or a published exception). **No supply source is licensed or fetched (#195)**, so on real data every row would need an exception | S07/S08, #195 |
| 4 Attributable control plane | #236 | **error: no evidence supplied** | `test/admin-audit.mjs` (88/88): 8 mutating admin handlers commit through `recordAudited`; `test/admin-backfill.mjs` audits each backfill write | A route inventory as evidence (`routes[]` with `mutating`/`audited`, `mutations[]` with audit rows). The current coverage check matches handler **names** (`Patch/Cancel/Refund/Replay/Delete/Run`), not routes. It does not show that `/api/admin/provider-registry`, `/api/admin/retention/run` or non-admin configuration writes are inventoried. Each must be reported as audited or explicitly out of scope | S12 |
| 5 Desktop + 390px workflow | #108, #116, #222 | **pass (chromium only, demo fixtures)** | `node test/acceptance/browser-matrix.cjs --engines chromium --require-engines chromium --views test/acceptance/views-research.json` on `dist/` built at `df2de95`: discover, inspect, compare and export reached by keyboard at desktop and 390; loading, empty and degraded states seen; 0 failures, 7 known deviations (#136 focus ×6, #80 404 ×1). `workflows_evidence` passes `evaluate()` | Firefox and WebKit are not installed here, so they are **not tested**. The views run on demo fixtures, not the first-25 slice. No baseline yet for flake tolerance | S05/S11/S14, S03 (engines in CI) |
| 6 Restore rehearsal | #112, #244 | **fixture-only rank-snapshot replay** | `node scripts/replay-rank-snapshot.mjs test/fixtures/rank-snapshot/archive-01.json` → MATCH `34d4ce3c…` | No second model version and no model+snapshot restore from stored artifacts on an isolated environment. **Operational recovery has not been rehearsed** (#531). Gate 6 at M1 may be met "on fixtures" (#246), but only once the rehearsal uses the `rehearsals[]` shape (model version, environment, restored outputs hashed by the gate) | S08/S09, #531 |

Contracts (#83), same run: data_status, genuine_zero, freshness and export_reproducible pass. `withheld` reports 5 findings, all under dated exceptions in `test/fixtures/release-candidates/exceptions.json` (#387). The plain report lists `contract:withheld` as blocking, and the candidate artifact keeps it blocking: **exceptions.json entries are not #246 waivers** (no audit-log write, different schema). Whether they count as waivers is an owner (product) decision under the #246 waiver rule.

## Applicability, cost, freshness, waivers (task 9)

Added to `scripts/release-gates.mjs` as `GATE_POLICY` and `candidateArtifact()`. Tests in `test/release-contract.mjs` (95/95):

- **Applicability:** `not_applicable` stands only when the bundle declares `flags_source`; otherwise it is an evaluation error. Flags are never defaulted.
- **Candidate binding:** the artifact names one commit. Evidence produced for another commit, with no commit, or from a dirty tree, blocks.
- **Freshness:** a pass or waiver on undated evidence (`collected_at`), or on evidence older than the gate's maximum age, becomes an evaluation error. Maximum ages: 24h for gates 1–4, 72h for gate 5, 90 days for gate 6 (periodic). The gates themselves still evaluate at the bundle's own fixture clock.
- **Stage:** gates 1–3 pre-merge, gates 4–5 pre-deploy, gate 6 periodic.
- **Cost:** measured as the median of 3 local runs on 2026-12-14. Gate 2 / `release-candidates`: 0.58 s. The `release-contract` evaluator: 0.12 s. Claims lint inside `claims`: about 1.1 s. Gate 5 browser matrix (chromium, research views): one run, on the order of minutes; to be repeated before a figure is recorded. Gates 1, 3, 4 and 6 have no producer, so their cost is `null` ("unmeasured"), never 0.
- **Calibration:** gates 1–4 are exact. Tolerances for gates 5 and 6 stay unset until a baseline exists.
- **Waivers:** unchanged. Role ∈ {release_manager, designated_owner}, named actor, reason, audit reference and expiry; an expired waiver fails. The role list remains **provisional until product sets the waiver rule**.

## Combined-candidate rehearsal (task 19)

`df2de95` is main after PR #639 (S03 integrator batch). Every session's merged work is on main in merge order, so the "combined candidate" here is main plus S15's additive files. Rehearsal:

| Step | Result | Failure → owner |
|---|---|---|
| `npm test` (all registered suites) | see the handoff for the run result | any failing suite → its owning issue |
| `node scripts/candidate-gates.mjs` | `fail`: `control_plane` (no evidence), `contract:withheld` (exceptions are not waivers), `candidate` (uncommitted tree at evaluation time) | control_plane → S12/#236; withheld → #387/#554 owner decision; candidate → rerun on the committed head |
| Browser matrix, chromium | pass | other engines → S03 (CI engines) / #140 |
| Rank-snapshot replay | MATCH | model restore → #531/#244 |
| Claims lint over `dist/` | 0 failing, 16 dated exceptions | copy → S11; RWA → #128/#129; compliance grade → #544 |
| Licence register | well-formed; nothing active | wiring → #195 owner decision |

The open PRs (#640–#646, #359) are not part of this candidate. They are rehearsed by their own sessions before merge.

## Next executable steps

1. S12: emit `gates.control_plane` evidence (`routes[]`, `mutations[]`) from the route table, and mark each non-admin configuration write as audited or out of scope.
2. S07/S08: emit `gates.provenance` and `gates.top25_reconciliation` from the first-cohort pipeline; flip `risk_snapshots` / `top25_ranking` in `required.json` in the same PR.
3. S03: run `node scripts/candidate-gates.mjs --out gate-artifact.json` in the pre-deploy job on the committed head, attach it to the release summary (#84), and add firefox and webkit to the browser job.
4. Product owner: confirm the waiver roles, and whether `exceptions.json` entries count as waivers.
