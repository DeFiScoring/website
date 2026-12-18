# Directory and ranking set: status, 2026-12-15 (session 014eo2)

Assignment: 20 tasks covering #110, #111, #149–#172 and #513. Base: `main` @ `cabd152a`. Claim: #200 comment 7753373620.
This work builds on `docs/handoffs/2026-12-14/S07.md` and does not duplicate S07's active PRs.
Everything here is synthetic and offline: no production setting, secret, DNS, billing, provider access or deploy.
`AGENTS.md` does not exist in the repository, so no instructions came from it.

## PRs from this session

| PR | Head | Issues | Content |
|---|---|---|---|
| #878 | `eecb96d4` | #164, #167, #171 | Recovers #497, which merged into a stack branch after #401 and never reached main. It brings netting rules 1.1.0 (withhold unreconciled), the `deployment-chains.js` join and RWA cohort rules 2.0.0. The merge is clean; 251/251. |
| #881 | `456d66f7` | #150, #152, #157, #166 | EXPLAIN checks on the library's own SQL (a controlled regression proves them); as-published checks for fixtures 05 and 07; `matched` and the wording on the excluded queue; an optional per-IP `readRateLimit` on `handleV1` with a typed 429. 251/251. |

## Task status

| # | Issues | Status | Evidence or blocker |
|---|---|---|---|
| 1 | #110, #111 epics | Reconciled | This table plus the S07 handoff. Epic boxes close with their children. |
| 2 | #149 | In active PR (S07) | #705: collision vs redenomination. Two approvals are owner-only. |
| 3 | #150 | Done in #881 | Library query plans. Schema, provenance, as-of and old/new compatibility are already on main (`test/registry.mjs`). |
| 4 | #151 | Met except one item | Classification methodology anchor in the shared `methodology.md` (docs owner). |
| 5 | #152 | Done in #881 | All eight fixtures check current and as-of or as-published state. Hash replay, triggers and evidence refusals are already on main. |
| 6 | #153 | In active PR (S07) | #705: independent catalogued count. |
| 7 | #154 | **Blocked (S03)** | Scheduled reconcile job (cron) and a findings-storage migration slot. |
| 8 | #156 | In active PR (S08) | #670 |
| 9 | #157 | #881, plus earlier work on main | Front-door replay through `worker.fetch` and Pages is on main (#561). #881 adds `matched` on the excluded queue. **Open:** response size and D1 rows-read for the 25- and 100-asset fixtures (the D1 shim does not count rows read; needs a counting shim or `wrangler dev` metrics); copy review (owner). |
| 10 | #158 | **Blocked (S09)** | Authorised steward HTTP route needs #117. |
| 11 | #159 | In active PR (S07) | #705: field-level parity. |
| 12 | #160 | Met | Licence classes wait for #195/#114. |
| 13 | #161 | #685 open; licences blocked | #195/#114 |
| 14 | #162 | Met offline; **blocked** | FX ingestion (#114); runner wiring in `scheduled()` is S03's. |
| 15 | #163 | Met | Replay of each stored cap from its cited rows is on main. |
| 16 | #164 | #878 | Rules 1.1.0 reach main. **Owner:** the per-leg amount contract for netted rows. |
| 17 | #165 | Met | rank-snapshot 134/134 |
| 18 | #166 | #691 (S07) and #881 | Schemas in #691; read rate limit in #881 (router line S03; 120/min proposed). **Open after #691 merges:** price/supply source ids and `observed_at` on ranked rows, plus the chain-walk test. #691 closes `rankingRow`, so this must change the schema in the same PR. |
| 19 | #167, #513 | #878 (join); #513 in #704 (S08) | **Blocked (S03):** a publish-job caller for `persistCoverage`. Licensed reference totals wait on #114/#195. |
| 20 | #168–#172 | #707 (#168, S07); #878 (#171) | **#169/#170:** live rows are withheld on #195/#114, release gates and a measured gate baseline. **#172 (owner):** a per-cohort measure key and the "indicative" label. |

## Requests on #200
- **SUITES line (from #878):** `deployment-chains`.
- **Router line (from #881):** `readRateLimit: (r) => rateLimit(r, env, "/api/v1:read", 120, 60)`. The limit value is for the owner or S03.

## Owner-only
- #164 per-leg amount contract.
- #172 measure key and label.
- #166/#157 copy review of "All" wording.
- #149 approvals.
- v1 read limit value.
- Licence decisions (#195) and FX source (#114).

## Resume
```bash
git fetch origin claude/hopeful-hopper-ti9onj-s07-registry-checks && git checkout claude/hopeful-hopper-ti9onj-s07-registry-checks && npm ci && node test/run.mjs
```

Next repository-only items:
1. After #691 merges: source ids and `observed_at` on ranked rows, with the schema and a chain-walk test (#166).
2. A rows-read counting shim and a size/rows-read baseline for the 25- and 100-asset fixtures (#157).
