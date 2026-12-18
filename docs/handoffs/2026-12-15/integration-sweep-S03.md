# Integration sweep, 2026-12-15 (#200)

Branch `claude/nifty-ptolemy-jkj6r1`, based on `main` @ `cabd152a` (PR #689 merged).
Live issue and PR state read from GitHub on 2026-12-15, before any change.
Nothing here merges another PR, applies a migration or changes production.

## 1. What this branch lands

| Change | Source | Evidence |
|---|---|---|
| Rebuilt S02 workflow patch `docs/handoffs/2026-12-15/S02-S03-integration.patch` (sha256 `d3d74041…`, rebuilt on #681) applied 3-way. Two hunks conflicted only on #574 pin comments; the five new steps now carry exact versions. | S02, PR #671 (merged) | action-pins 24/24, workflow-guards 76/76, pages-workflow 87/87, pages-pipeline 65/65, release-record 204/204, worker-internal-paths 16/16 |
| `dependabot-config` PR-safety rule accepts the narrower attest gate (`schedule \|\| workflow_dispatch`) the patch introduced; a gate admitting `pull_request`, `always()` or none is still refused (3 negative cases). | follow-on from the patch | dependabot-config 45/45, security-quality 39/39 |
| `handleAccountExport` reads `worker/lib/account-export.js` (personal-feature data). `worker/index.js` 3343 → 3340 lines. | S12 request 3 (7740357765), PR #686 | account-export 22/22, account-matrix 176/176, dsar 11/11 (same as S12's numbers) |
| `worker/index.js` size ratchet and the known-failures repair, taken from #687; ratchet lowered to 3340. | S03 #687, #532 | worker-entry-ratchet 8/8, known-failures 35/35 |
| 35 runner lines at their requested anchors (S02, S04, S08, S09, S10, S11, S12, #687 queue). | #200 requests | each passes standalone under the net guard |
| Browser steps in `tests.yml`: `data-table-a11y.cjs` (#535), `perf-baseline.cjs` (#537). | S11 7732553425, S05 7740829931 | 96/96 and 32/32 locally in Chromium |
| `test/manifest.json`: every `test/` script classified once; `dependabot-config` lists its workflow. | #556 | test-manifest 25/25 (24/25 on main) |
| Release evidence record: `ATTEST_HEARTBEAT_URL` added as a dated addendum, status UNKNOWN. | #681 secret, #126 inventory | publishers 108/108 (107/108 on main) |
| `docs/contract-index.json`: 15 requested entries promoted to main, 29 added. | #200 | contract-index 112/112 |

Full `npm test` on the commit: see section 7.

## 2. Remaining conflicts (trial merge of every open PR onto this branch)

| PR | Owner | Textual conflicts | Shared-gate result after merge | Action |
|---|---|---|---|---|
| #687 | S03 | attest.yml, contract-index, ratchet json, action-pins, manifest, run.mjs | — | **Superseded** by this branch (it applied the stale 12-14 patch). Close after this lands. |
| #696 | S01 | CHANGELOG, contract-index, known-failures, manifest, run.mjs | — | S01 rebases: keep timeouts/run-summary; drop the duplicate registrations. |
| #698 | S01 | deploy/security-quality/tests workflows, integration-evidence, release-guards, action-pins, manifest, run.mjs | — | Blocked on OWNER-78-1 (single `ci.yml` verdict vs S02's Tests result / Pages result jobs, now on this branch). |
| #704 | S08 | CHANGELOG, validation-pilot-cases.mjs, network-profile.js | — | S08 rebases. |
| #691 | S07 | CHANGELOG | — | S07 rebases (trivial). |
| #685 | codex (#551/#552) | CHANGELOG | adds lines to `worker/index.js` → ratchet needs an explained entry | Author rebases; edits a shared file directly. |
| #359 | S09 | run.mjs (end-of-list append; resolution is the union) | — | Ready for owner approval; see section 3. |
| #878 | S07 | clean | test-manifest: `deployment-chains.mjs` unclassified | Add manifest entry + SUITES request. |
| #876 | S14 | clean | test-manifest: `alert-rules-v1.mjs`, `alert-store-d1-limits.mjs` | Same. |
| #874 | S15 | clean | test-manifest: `agent-plan`, `flow-reconcile`, `licence-register`, `loan-health` | Same. Also a second claims lint overlapping #842. |
| #700 | S13 | clean | test-manifest: `dependency-explorer(.mjs, -a11y.cjs)`, `dependency-view` | Same. |
| #682 | codex | clean | test-manifest: `build-isolation.mjs`; edits `test/run.mjs` directly | Move the line to a #200 request. |
| #881, #880, #879, #877, #875, #707, #705, #670 | various | clean | gates ok | #881 also needs its `readRateLimit` router line applied after merge. |

## 3. Migrations (#82, #200)

* Shipped `0001`–`0042` (37 files): all checksums match; no open PR edits one (#359's "modified 0017" is relative to its ancient merge base, not main).
* Proposed: #359 → `0029, 0030, 0031, 0033, 0035` (allocated slots); #670 → `0045`. All additive (new tables and triggers; one nullable `ADD COLUMN` on `admin_audit_log` in 0030).
* `scripts/migration-candidates.mjs 359 670`: populated upgrade passes through all 31 later files, **ordering fails: gap at 0043**.
* Late application: applying #359's slots after `0001`–`0042` (production's real order) gives the identical schema (376 objects) as sorted order.
* **Gap:** slots `0043` (#508, PR #649) and `0044` (#529, PR #663) were allocated, both PRs merged without the file. #670 cannot land `0045` until those two are written or released.

## 4. Routes, schemas and boundary (#80)

* 14 `/api/v1` method+path pairs: declared, answered, reachable from `worker/index.js`; index agrees (contract-index, v1-router 20/20, v1-dispatch 47/47).
* #80 routing contract: `GET /api/` static, `/api/...` dynamic, `GET /` home, `POST /` and `/profile` dynamic, `/badge/` static page + `/badge/<addr>.svg` dynamic, `/health`, `/onchain/*`, `/card/*`, `/share/*` dynamic: all asserted (pages-router 54/54, release-boundary 74/74). Reserved paths 404 before assets (worker-internal-paths 16/16).
* Not met: isolated preview/staging bindings and the Stripe/SIWE staging fixture. `wrangler.jsonc` has no non-production environment; `workers.dev` is production.
* Open overlaps in the index (no owner agreed): source registry; observation identity; ranking-row composition; rating by identifier route; model and coverage history routes.

## 5. Evidence gates (task 7)

`scripts/release-schema-gate.mjs` refuses (exit 1) a malformed value, a reversed or duplicate range, slots past the tree, and any pending file. An **empty** `D1_SCHEMA_READY_THROUGH` is `unattested`, exit 0. That is documented owner policy (release-publisher.md §7), not a defect, but it is a fail-open.
**Production D1, read on 2026-12-16 (read-only `SELECT`s through the Cloudflare API, database `defi_health`, id as in `wrangler.jsonc`):** `d1_migrations` records 14 files, `0001`–`0013` and `0015` (last applied 2026-12-10 23:49Z). `sqlite_master` agrees: 25 tables, all from those files plus `stripe_events` (0014, created by hand, as the 12-13 export found). **No table from `0016`–`0042` exists.** Production is 27 migrations behind `main`, and because the variable is empty the deploy gate lets `main`'s code publish against that schema. The 12-14 record's `0001-0028,0032,0034,0036-0039` was the value to set *after* migrating, not the applied state.

Release candidates (#554): 6/6 producers ran, 153 cases; 5 findings, all under dated exceptions expiring **2027-01-12**; 0 unresolved. The withheld-status mapping review is still owed.

## 6. Owner decisions and follow-up owners

| Item | Owner |
|---|---|
| Apply `0014` (ledger only: table exists) and `0016`–`0042` to production D1 (`npm run migrate:remote`, after a backup), then set `D1_SCHEMA_READY_THROUGH`; decide `--require` | Owner |
| Approve landing #359 (migrations 0029–0035 to apply to production afterwards) | Owner; S03 lands it |
| Write or release slots 0043/0044 | #508 (S06), #529 (S09) |
| OWNER-78-1: one CI verdict (#698) vs per-workflow results (now on main via this branch); merge_group for tests/pages (#572); one test run per SHA (#571) | Owner, then S01 |
| `/prototype/713/` claims: register, exclude from lint, or unpublish (`claims-register` 38/40, deferred) | Owner; #540, #839 |
| Five withheld-status mappings before 2027-01-12 | Owner; #554 |
| Isolated preview environment (#80 items 5–6) | Owner (Cloudflare) |
| Stranded #841 (HA store, merged into a stack branch) | S09 |
| Rebase #696, #698 | S01 |
| Manifest entries for #874, #876, #878, #700, #682 | S15, S14, S07, S13, codex |
| Close #687 as superseded | S03 |

## 7. Tests

Final, after merging `main` @ `580e24bb` (through #903): `CONTRACT_INDEX_BASE=origin/main npm test` **298/298 suites, 16,365/16,365 checks**, offline, net guard on.

Merges that landed during the sweep needed:
- `claims` and `build-isolation` were red on `main` @ `9efbc175`: #887 (#524) added "It does not state a probability of default" to two published scripts. Registered as a negating disclosure in `docs/claims/register.json`, using the owner's row `not-a-probability-negation` from #901 byte-for-byte, so #901 and this branch merge cleanly in either order.
- Registered from recorded requests: `alert-store-d1-limits`, `alert-rules-v1` (S14 handoff), `restore-rehearsal` (#888, request on #200), `licence-register` (S15 handoff). `build-isolation` (#682) recorded in the index.
- **Deferred, no runner request on #200** (each passes standalone): `agent-plan` #862, `correction-cases` #750, `economic-admission` #747, `flow-reconcile` #849, `history-selectors` #746, `loan-health` #850, `lookthrough-graph` #749, `model-compare` #851, `portfolio-cutoff` #847, `portfolio-membership` #844, `usage-ledger` #857, `refusal-metrics` #223. Their authors request a SUITES line on #200 and S03 registers them.
- S14's `/api/v1/alerts/*`, watchlist, views, review and reports routes (S14 handoff, request 3) are not wired: they need handlers on `main` first.
