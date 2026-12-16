# S04 sprint 10 handoff, 2026-12-15: scoring integrity, model registry and risk governance

**Owner and trackers:** S04. Parent trackers: #106 (M0) and #112 (model registry).
**Previous handoff:** `docs/handoffs/2026-12-14/S04.md`. This file records what changed since then.
**Ground rules:** every result below is offline, on synthetic or recorded fixtures, under the enforcing net guard.
**Not done by this session:** nothing was merged, deployed, migrated, activated or published. No production data was read. No independent review was performed, and none is claimed.

## PRs and branches

| PR | Branch | Head | What | State |
|---|---|---|---|---|
| #684 (owner, codex) | `codex/ci-data-fixes-587-594` | `ebb3a67b` | #590 and #591: withholds the carried outage row; invalid stored score → 200 unavailable, `no-store` | Open, clean, CI green. Merging is the owner's |
| #670 (S08) | `claude/nice-lamport-y3bjdl-s08` | `62804a04` | S08 registry and governance stack (#112) | Draft. CodeQL failing (3 alerts); fixed in #690. This session did not push to it |
| #690 (S04) | `claude/relaxed-sagan-q6ysb0-s04-670` | `2634aa93` | #670 + main `4f50091a` (clean merge) + the CodeQL escaping fixes | Draft |
| #689 (S04) | `claude/relaxed-sagan-q6ysb0-s04-523` | this file's commit | #523 browser-scorer inventory and scan; this handoff | Draft |

**Integration requests:**
- To S03, on #200: comment 7740364451. It covers SUITES lines, the manifest, migration slots 0045–0052, V1_ROUTES, the contract index and `worker/index.js`.
- On #670: comment 7740364888, explaining how it relates to #690.

## Model and contract versions (all as found; none changed here)

| Model or contract | Version | State |
|---|---|---|
| `wallet-credit` | `2026.11` (`SCORE_MODEL_VERSION`) | Live legacy; registered outside the gate; card #524 |
| `wallet-health-legacy` | `legacy` | Registry still says `active`; no route computes it since #173 |
| `protocol-safety` | `legacy-2026` | Live legacy; the abstaining version is not registered (decision 3) |
| `rwa-asset-heuristic` | `browser-2026` | Registered `retired`, unpublished (#121) |
| Abstention contract (#178) | v1, hash `df3d40cd…` | #670 only. Fixture-only |
| Critical conditions (#525) | `1-draft` | #670 only. Fixture-only |
| Deployment evidence (#506) | 1.0.0 | #670 only. Fixture-only |
| Loss events (#507) | 1.0.0, taxonomy 1 | #670 only. Fixture-only |
| Model monitoring (#526) | 1 | #670 only. Fixture-only |
| Evidence items, taxonomy (#184) | 1 / 1 | #670 only. Fixture-only |
| Protocol track (#505) | draft-0.1.0 | Research, not activated |
| Change control (#185) | 0.2.0 | Rollback rehearsal recorded on synthetic data |
| Browser-scorer inventory (#523) | 0.1.0 | New in #689 |

**States, recorded separately:**
- **Fixture-only:** everything in #670 / #690.
- **Shadow:** none running.
- **Published:** none. No asset or protocol risk rating is published.
- **Independently reviewed:** none.

## Tested SHAs and results

| Tree | Result |
|---|---|
| #690 `c85c911e` (#670 + main) | `npm test` 246/246 suites, 13,553/13,553 checks |
| #690 `2634aa93` | deployment-evidence 70/70, model-monitoring 46/46, quantity 150/150 |
| #690, S08 suites standalone | model-history 55/55, model-monitoring 46/46, risk-cohort-evidence 56/56, risk-cohort-public-reads 14/14, risk-cohort-packet 31/31, deployment-evidence 70/70, loss-events 54/54, protocol-track 54/54 |
| #684 merged with main (`f89a18be`, local) | alert-missing-data 17/17, badge-score-cases 67/67, explain 20/20, legacy-row-carryover 34/34, legacy-row-class 48/48, observations 99/99, read-api-v1-caps 156/156, watchlist 20/20 |
| main `4f50091a` | unavailable-inputs 97/97, protocol-score-status 80/80, wallet-score-inputs 16/16, causal-outage 76/76, status-matrix 59/59, alert-missing-data 15/15, fx-status 22/22, currency 38/38, score-boundaries 219/219, api-legacy-shapes 46/46, api-legacy-additive 54/54, legacy-model-cards 29/29, legacy-row-carryover 30/30, badge-score-cases 30/30; `score-mutants` 65 of 65 detected |
| #689 | browser-scorers 49/49 |

## The 20 tasks

| # | Task | Status | Evidence / what remains |
|---|---|---|---|
| 1 | #684, #590, #591 | **Verified; merge is the owner's** | #684 implements owner decisions 4, 5 and 7 as recorded in its `docs/data-status.md`. Its suites pass on the merge with main. The cron alert finding (strict xfail on 2026-12-14) is fixed there: alert-missing-data goes from 15+1 xfail to 17/17. Open: decision 6 (production canary row) |
| 2 | #119, #551 abstention | **Verified on main; 3 decisions open** | unavailable-inputs 97/97, protocol-score-status 80/80, wallet-score-inputs 16/16. Open owner decisions 1 (abstention cache), 2 (`MIN_COVERAGE`) and 8 (explorer-down partial score) |
| 3 | #124 status through consumers | **Partly done** | status-matrix now 59/59 (S02-086 resolved on main); causal-outage 76/76; alerts covered by #684. Open: D1 rows carry no status column (needs a migration slot); exports for non-protocol surfaces |
| 4 | #73 FX unavailable | **Verified; 1 gap** | fx-status 22/22, currency 38/38, both in SUITES. Gap: no FX row in a #124 consumer matrix. The protocol status-matrix has no currency surface, so the row belongs to the portfolio surface |
| 5 | #83, #592 golden fixtures and boundaries | **Verified for #592; #83 partly** | score-boundaries 219/219; 65/65 mutants detected. Open: the 80% concentration boundary (model owner), the table-edit review rule (#549), the evidence bundle in the required job (#107), billing and alert evidence from their owners |
| 6 | #180 frozen scales | **Verified; wiring blocked** | api-legacy-shapes 46/46, api-legacy-additive 54/54. `scale`/`model` are built but not served (S03 `worker/index.js`, decision 3). Asset risk stays under `/api/v1` in #670 / #690 only |
| 7 | #523, #524 scorers and cards | **#523 inventory and scan done (#689); #524 cards done** | browser-scorers 49/49. Open #523 counts: 25 private copies, 4 typed cut-offs, 3 unregistered scorers, 14 severity-label conflict files, 1 band-class conflict. These wait on relabelling (risk research), shared table and removal (frontend), and registry entries (S08). #524: legacy-model-cards 29/29 with 9 strict xfail (`card_ref`, S08; status sentences on shared surfaces) |
| 8 | #670 reconciliation | **Done as #690** | Clean merge, CodeQL fixed, full suite green. Requests re-filed on #200 |
| 9 | #156, #174 subjects and quantities | **Fixture-only in #670 / #690** | Remaining: risk-research review; protocol subject on `/api/score/{slug}`; #157 enum; owner: the protocol and portfolio conforming quantities |
| 10 | #175 lineage | **Fixture-only** | Order-independent lineage and growth measurement on a synthetic cohort. Remaining: independent review, #197 root cause, migration slot |
| 11 | #176 registry | **Fixture-only** | Hardening and `handlers/v1/models.js`. Remaining: slot 0046, 4 V1_ROUTES rows, owner production registration, `score.js` reading through the registry |
| 12 | #178, #186 bands, abstention, gate | **Fixture-only** | Abstention contract v1; `exclusionFor`. Remaining: numeric thresholds after the baseline, independent review, per-class fixture counts (#117) |
| 13 | #179 snapshots | **Fixture-only** | Compare-and-set pointer, verify on read, honest reconstruct. Remaining: slot 0047, `/api/v1/snapshots*` routes, a publication caller, a real cohort (S07) |
| 14 | #182, #183 first-25 | **Packet reproducible; no review** | `risk-cohort-packet` 31/31; nothing rated on real records. Independent review **not performed**; 13 packet gates open; every source `licence_missing` (#195); budgets unset (#146) |
| 15 | #184 evidence and overrides | **Fixture-only** | Remaining: slot 0049, routes, owner `max_seconds`, S12 audit actions |
| 16 | #185 change control | **Rehearsed on synthetic data** | Rollback rehearsal in `change-control.md` 0.2.0. `promote()` → `activationMissing` not applied (needs slot 0045 and an owner cutover). No shadow or canary has run on real data |
| 17 | #252, #526 history and monitoring | **Fixture-only** | Remaining: slots 0045 and 0050, SUITES, the S11 page, owner limits after the baseline, validator (#527) |
| 18 | #525 critical conditions | **Fixture-only** | 8 codes, `1-draft`. Remaining: slot 0048, vocabulary review, who may confirm (S12), S11 render |
| 19 | #505, #506, #507 protocol track | **Fixture-only / research** | Every threshold null; insufficient is never neutral. Remaining: slots 0051 and 0052, security and independent review, the first reviewed loss dataset (#195) |
| 20 | #106, #112 M0 acceptance | **Open** | #106 closes after #684 merges and decisions 1–3 and 6–8 are settled. #112 closes only after its children clear the gates above |

## Remaining gates

- **S03 (#200):**
  - SUITES lines for `browser-scorers`, `legacy-model-cards` and the 8 S08 suites;
  - manifest entries;
  - migrations 0045–0052;
  - V1_ROUTES;
  - contract-index rows;
  - the `legacy-additive` wiring;
  - the `"Moderate"` default.
- **S08:** `card_ref` on the legacy entries, and choosing between #670 and #690.
- **Risk research:** relabelling under #523, the #156/#174 labels, the critical-condition vocabulary.
- **Independent reviewer, outside these sessions:**
  - the #183 packet;
  - #175, #178 and #186;
  - #506 security review.
- **Activation and publication:** none until the slots are applied and the owner records the cutover. Numeric thresholds and limits wait on the baseline (S09, #118).

## Owner decisions (none taken by this session)

1. Merge #684.
2. Data-status decisions 1, 2, 3, 6 and 8 (`docs/data-status.md`).
3. The production canary row for the smoke check (decision 6). Seeding it is a production data change.
4. #670 versus #690 as the integration candidate.
5. Applying migrations 0045–0052 in production once they exist: back up, then `npm run migrate:remote`.
6. Production registration of the legacy models.
7. Override `max_seconds`.
8. Monitoring limits.
9. The protocol and portfolio conforming quantities.
10. The 80% concentration boundary (#592).

## Resume

1. Check #684, #689 and #690, and #200 for S03's answer.
2. If S03 allocates or applies anything, turn the matching `test/fixtures/**/proposed-*.sql` into the allocated migration on a new `claude/relaxed-sagan-q6ysb0-*` branch, one PR per slot.
3. When a #523 count falls, lower its pin in `test/browser-scorers.mjs` and update `docs/data-contracts/browser-scorers.json` in the same commit.
