# Handoff: risk model, evidence and validation, overnight Session 05 (`DFS-20261223-S05R`)

Checked against `main` @ `7853b1e2` and later, 2026-12-24 UTC. All data was synthetic. This session merged nothing, deployed nothing, applied no migration and recorded nobody's approval.

This adds to two earlier handoffs, which list every issue one by one: [model registry and validation](../2026-12-23/model-registry-S05.md) and [asset classes](../2026-12-23/S06-asset-class-evidence.md). What follows is what changed since.

## Result

- All 50 assigned issues are open. Except for the merges below, each one waits for a person or for data that is not available yet.
- The owner merged #1369, #1370, #1378, #1409, #1439, #1445, #1447 and #1458.
- **#119 is the closest to closing.** Every acceptance item is met on `main`. Risk research still has to confirm the abstention rule (`docs/data-status.md`, open decision 2).

## Open pull requests

Merge in any order unless noted. All are based on `main`.

| PR | Issues | What it does | Migration |
|---|---|---|---|
| #1463 | #251, #179, #187 | Stored evidence, model and snapshot rows can no longer be replaced with `INSERT OR REPLACE` | 0067 |
| #1393 | #176, #179, #184, #185, #252 | Reserved registry, snapshot and evidence migrations, with the same guard | 0046, 0047, 0049, 0050 |
| #1368 | #527, #526, #185 | Promotion needs a current validation. New here: replaced, undated and same-time records can no longer hide a failure | 0065 |
| #1406 | #506, #507 | Deployment-evidence and loss-event stores. New here: a second open period can no longer be added closed. **Waits for security and independent review** (owner decision) | 0051, 0052 |
| #1429 | #513 | Attribution store, with the same fix | 0068 |
| #1461 | #808 | Two digests ignored changes inside nested values | none |
| #1462 | #180 | The health-score page and onboarding stop calling `POST /api/health-score` | none |
| #1483 | #189 | Reserve reports that disagree on the same date withhold the reading | none |

**Conflicts to expect:** #1368, #1406, #1429 and #1463 each add an entry to `docs/contract-index.json`. Keep both sides, then run `node test/contract-index.mjs`.

**#1463 also raises an output limit in `scripts/workerd-harness.mjs`.** Without it, `migration-ledger` stops partway once `main` holds about 66 migrations. If several migration pull requests merge before #1463, expect that failure.

## Checks

- **Eight branches merged together** on `main` @ `68e3e176` (#1409, #1393, #1368, #1406, #1429, #1458, #1461, #1462 with #1463; #1483 and the last commit of #1368 came later): all 546 runner suites pass. `integration-evidence` failed once under load and passed alone.
- **Deferred suites on the same tree:** 19 of 40 fail when run here, and the same 19 fail on `main` alone. Some need a prepared build or an argument; the rest are older failures.
- **Raw SQL attacks** on every guarded table in 0065, 0067, 0051, 0052 and 0068: all refused, each with a control that succeeds without the guard.
- **#1458, checked independently:** outage hours and holder concentration against a brute-force count, 20,000 random cases each, no difference.
- **After the combined run:** #1368 `model-validation` 90/90; #1483 `class-oracle` 31/31 and `class-stablecoin` 114/114.

## Decisions and people needed

| Who | What | Issues |
|---|---|---|
| Owner | Apply the pending production migrations. 14 of 56 were recorded on 2026-12-23 (S01, #82) | #82, #176, #179, #184 |
| Owner | Appoint a validator who wrote none of the models; say whether going without legal advice is an accepted risk | #527, #526 |
| Owner | License one data source and set its freshness budget (#195, #146). Real cohorts, baselines and thresholds all start here | #182, #183, #245, #248, #251, #254 |
| Owner | Security and independent reviewers for #1406 | #506, #507 |
| Risk research | Confirm the abstention rule | #119 |
| Risk owner | [Which stablecoin facts move a severity](../../decisions/stablecoin-evidence-severity-189.md). Recommendation: show them only, until a baseline exists | #189 |
| Risk research | Review the critical-condition vocabulary | #525 |
| Independent model reviewers | Class cards, outcome definitions, frozen cohorts | #187 to #192, #249, #748, #772, #824 |

## Next actions

1. When #1462 is live, announce the removal of `POST /api/health-score` with `Deprecation` and `Sunset` headers. The owner set 180 days of notice, counted from that announcement (#180).
2. After each merge, recheck the related issue on `main`.
3. The same replace gap exists in tables owned by other sessions (0009, 0018, 0027, 0029, 0033, 0035, 0036, 0039, 0044, 0053, 0058, 0059). Each owner adds the guard; the pattern is in 0067.
4. #525: whoever adds a rating to the ranking or watchlist API adds `critical_condition` beside it.
