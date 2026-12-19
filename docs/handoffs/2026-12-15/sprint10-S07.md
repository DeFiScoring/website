# Sprint 10 — S07 handoff: canonical asset registry, capitalization and rankings

Date: 2026-12-15. Base: `origin/main` 4f50091a (merge of #683). All work is offline and uses synthetic or in-repo public catalog data. This session made no merge, deployment, production setting, credential or live-provider call. It did not edit `test/run.mjs`, `worker/index.js`, workflows or `admin.js`, and allocated no migration. Simulated rankings are fixtures only. None is published as market data.

## Update 2026-12-19 (b): next items in progress

https://github.com/DeFiScoring/website/pull/1065 (branch `claude/s07-next-items`, code tested at `62b1484`; changelog note added in `081ec6d`; base `c857730c`). Status: open. It covers four resume items:

- **#157:** `lifecycle` is required and limited to the `registry_assets.status` values. Null reasons are checked against the schema's nullable fields.
- **#149:** EXPLAIN checks for the remaining resolvers. They found a full scan of `registry_events` in `resolveAsset`, which is fixed through the existing subject index (no migration).
- **#166:** ranking rows now carry source ids and observation times, and an integration test walks them to the stored observations.
- **#168:** reorder and replay at the API stage (5 variants plus a mutant).

Tests on this head:

| Suite | Result |
|---|---|
| v1-payloads | 140/140 |
| registry | 81/81 |
| read-api-v1-caps | 162/162 |
| cap-scenarios-api | 40/40 |
| Full run | 408/410 suites |

The two full-run failures are not from #1065:
- `changelog`: main already has duplicate notes for #174 and #73, and main's "Tests result" check is red at `c857730c`.
- `crypto-known-answers`: local `node_modules` was stale. It passes after `npm ci`.

Also seen on main: the #172 `indicative_value` measure key and label schema checks are now in `test/v1-payloads.mjs`, from another session. Recheck the #172 row in the task table against main before working on it.

Next repository items:
1. The #149 approvals (owner).
2. Carry `deployment-chains.js` and the rules from PR #497 to main (#164/#171).
3. Integrated mutants for the remaining API scenarios (#168).
4. The `handleV1` GET rate-limit option (#166), then the router line through #200.

## Update 2026-12-19: merged

All three S07 PRs and S04's #684 have merged into `main`. The owner merged them; this session merged nothing.

| PR | Merged (UTC) | Merge commit |
|---|---|---|
| https://github.com/DeFiScoring/website/pull/705 (#159, #153, #149) | 2026-12-15 23:43 | `b3a268a7` |
| https://github.com/DeFiScoring/website/pull/691 (#166) | 2026-12-16 23:38 | `1e3b4946` |
| https://github.com/DeFiScoring/website/pull/707 (#168) | 2026-12-18 18:35 | `9f21a711` |
| https://github.com/DeFiScoring/website/pull/684 (S04; #587, #588) | 2026-12-15 21:57 | `a22796e1` |

Effects on the task table below:
- Task 19: the "(undecided, #587)" test labels are no longer on `main`.
- Tasks 1, 4, 6, 13 and 15: their "pending #691/#705/#707" notes are resolved.
- The remaining items, data dependencies and next repository steps are unchanged.
- Resume step 1 is done. Start at step 2, from current `origin/main` (`c857730c` when this update was written).

## PRs from this session

| PR | Issues | Head (tested) | Tests on that head | CI |
|---|---|---|---|---|
| https://github.com/DeFiScoring/website/pull/691 | #166 | `1d255fa` | v1-payloads 120/120 (21 new); read-api-v1 66/66; read-api-v1-caps 156/156; full run 246/246 suites, 13,169 checks | green |
| https://github.com/DeFiScoring/website/pull/705 | #159, #153, #149 | `d036bfd` | registry-parity 38/38; inclusion 70/70; registry-lifecycle 61/61; registry 69/69; full run 246/246 suites, 13,162 checks | green |
| https://github.com/DeFiScoring/website/pull/707 | #168 | `1efa7f8` | cap-scenarios 65/65 (8 skipped, now labelled with where they run); full run 246/246 suites, 13,148 checks | pending |

Coordinated, not owned: https://github.com/DeFiScoring/website/pull/684 (S04, head `ebb3a67`). I posted an acceptance comment: https://github.com/DeFiScoring/website/pull/684#issuecomment-7740371368

## Task status (the 20 assigned tasks)

| # | Task | Status | Evidence / remaining |
|---|---|---|---|
| 1 | #149/#150 IDs, D1 registry contracts | Met in repo, pending #705 | #705 adds the collision-vs-redenomination contrast (03b, 4 checks). Open: EXPLAIN on the library's own queries; the two approvals #149 asks for. |
| 2 | #151 classification, control facets | Met except | Open: fixture 07 as-published (`knownAt`) check; classification methodology anchor in the shared `methodology.md` (needs #200). |
| 3 | #152 lifecycle, tombstones, validity, as-of | Met | registry-lifecycle 61/61 (on #705). |
| 4 | #153 inclusion policies, decision records | Met in repo, pending #705 | #705: `catalogued` is checked against an independent distinct count, and no subject may have two current decisions. Open: scheduled reconcile job (S03 cron). |
| 5 | #154 crosswalk, failure-atomic updates | Met | `6221fb2` (previous session): failed, partial and empty runs are refused. Open: findings storage needs a slot (S03). |
| 6 | #159 map in-repo catalogs | Met in repo, pending #705 | `registryFieldParity()`: in sync, 165 field comparisons, 0 differences. Seed: 11 chains and 15 protocols mapped; 8 yield tokens mapped-with-warning (underlying named by ticker, never linked); 7 RWA tokens mapped-with-warning and 1 skipped-duplicate. One mutation per list plus 2 registry-side mutations are each detected. |
| 7 | #157 directory API, pagination, identity resolution | Met | The replay of v1 payloads through `worker.fetch` and Pages is on main (`test/v1-payloads.mjs` front door). Open: the `lifecycle` null-reason; a rows-read measure. |
| 8 | #158 corrections | Met at library and API level | Open: the authorised steward HTTP route (#117, S12). |
| 9 | #160/#161 observations, source hierarchy | Met | observations 99/99. Licence classes wait on #195/#114. Observation contract changes: none this sprint, so nothing to coordinate with S06. |
| 10 | #162 ingestion, source-selection fixtures | Met offline | Runner wiring in `scheduled()` is S03's. FX ingestion is not implemented (#114). |
| 11 | #163/#164 precision, netting | #163 met; #164 kernel met | The #164 per-leg amount contract is undecided. Rules 1.1.0 and `deployment-chains.js` are still only on PR #497's stack branch (absent from main at 4f50091a). |
| 12 | #165 snapshots, ties, denominators, withheld | Met | rank-snapshot 134/134. |
| 13 | #166 cap/ranking reads, cache, history | Met in repo, pending #691 | #691 adds closed `$defs` (rankingRow, capitalizationDetail, historyPoint, correctionEntry). All pinned payloads validate, 10 mutations are refused, and the enums equal the code constants. Open: source ids/observed_at on ranked rows; a GET rate limit (needs a `handleV1` option, then a router line through #200). |
| 14 | #167 coverage | Partial | `persistCoverage` has no caller until the publish job is wired (S03). Licensed reference totals are blocked on #114/#195. |
| 15 | #168 named scenarios | Partial, pending #707 | #707 replaces the stale blocker labels. Both suites are in SUITES. Open: reorder/replay and integrated mutants in the API suite; two registered gaps there (#172 measure key and label; #164/#165 unreconciled-bridge policy). |
| 16 | #169 first-25 candidates, reconciliation evidence | Synthetic only | Synthetic publication works and the denominator decision is applied (coverage rules 1.1.0). Live rows are withheld on #195/#114, release gates and independent review. |
| 17 | #170 100-asset rehearsal, gates, rollback | Partial | The rollback alias is consistent (`6221fb2`). Gate values need a measured baseline. The stablecoin backing filter is missing. Production passes no `currentSnapshotId` (S03). |
| 18 | #171/#172 RWA and NFT cohorts | Transforms met; API gap | No NFT value is presented as circulating market cap by design, but today the row value is served under the `circulating_market_cap` key. The measure key and the "indicative" label need an owner decision. That gap is registered in cap-scenarios-api, not hidden. RWA rules 2.0.0 are on PR #497, not main. |
| 19 | #587/#588 verify PR #684 | Verified | On `ebb3a67`: observations 99/99, read-api-v1-caps 156/156, derived-row-guards 13/13, rank-snapshot 134/134. The behaviour matches the 15 Dec owner decisions. Reported to S04: the test labels at `test/read-api-v1-caps.mjs` ~376/380 still say "(undecided, #587)". The owner merges. |
| 20 | #589/#110/#111 snapshot integrity, epic acceptance | #589 met in repo | Publisher reconciliation is `b86c95c`, and migration 0042 is on main. #110/#111 epic acceptance waits for #691, #705, #707 and #684 to merge, plus the data dependencies below. |

## Reconciliation results

- Seed vs lists (#159): 165 fields compared, 0 differences. Report counts are in `docs/data-contracts/registry-seed-report.md`.
- Inclusion (#153): included + unranked + excluded + pending = catalogued, which equals the independent distinct count (inclusion 70/70).
- Snapshot (#589, #165): publisher reconciliation holds (rank-snapshot 134/134 on main and on #684).
- Scenarios (#168): 65/65 at the fixture stage; 26 pass at the API stage, with 3 registered gaps (2 for #172, 1 for #164/#165).

## Remaining data dependencies (gated, not repository work)

- Licensed market, price and supply sources (#195), and the FX source and licences (#114). Every live row stays withheld until they land.
- Release gates and their activation, and independent review (#169, #170).
- Production `currentSnapshotId` and the rollback alias config (S03 and the owner).
- Owner decisions: the #164 per-leg amount contract; the #172 NFT measure key and indicative label; the licence purge operation.

## Requests outstanding for S03 (#200)

- Router: a GET rate limit for `/api/v1`, after S07 adds a `handleV1` option.
- Runner: market ingestion in the `*/30` branch, after #195 and #153/#154 inputs exist. Publish-job wiring so `persistCoverage` has a caller.
- No migration slot is needed for this sprint's PRs.

## Exact resume actions

1. Check the three PRs: `gh api repos/DeFiScoring/website/pulls/691`, `…/705`, `…/707`. If main moved, merge `origin/main` into each branch (no force-push) and rerun the full suite:

```bash
git fetch origin && git checkout claude/s07-catalog-field-parity && git merge --no-edit origin/main && PLAYWRIGHT_CHROMIUM_EXECUTABLE=/opt/pw-browsers/chromium node test/run.mjs
```

2. Next repository items, in order:
   - #157 lifecycle null-reason;
   - #149 EXPLAIN checks on registry queries;
   - #166 source ids on ranked rows, then the `handleV1` rate-limit option;
   - #168 reorder/replay in cap-scenarios-api;
   - #172 measure key, once the owner decides;
   - carry `deployment-chains.js` and rules 1.1.0/2.0.0 from PR #497 to main (#164/#171).
3. On #684: confirm S04 relabels "(undecided, #587)". The merge is the owner's.
