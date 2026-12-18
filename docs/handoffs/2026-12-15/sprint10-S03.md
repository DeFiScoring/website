# Sprint 10, session 03 handoff, 2026-12-15: central integration, D1 and API routing

Role: central integration under the #200 contract. Primary issues: #82, #200, #531, #532, #550, #562, #575, #594, #595. The resume actions are at the end.

Nothing in this session merged a PR, applied a migration to any remote D1, changed a binding, secret or route in production, or re-ran or bypassed a check. Production D1 inspection is listed under owner actions; it was not done here.

## Checkpoint

| | |
|---|---|
| Base | `main` @ `4f50091a` (merge of #683). Main had not moved at the time of writing. |
| Branch | `claude/dreamy-ritchie-3nevrw-s03-integration` |
| Commits | `c7ea61f5`: S02 integration patch applied, 20 queued suites registered (#200). `dabd70ba`: `worker/index.js` size ratchet (#532). Then this file. |
| PR | opened from this branch for review; see #200 for the link. Not merged. |
| Migrations | 37 on main: 0001–0028, 0032, 0034, 0036–0042. No migration file is added, renamed or edited by this branch. |

## Integration ledger

### Applied on this branch

| Item | Source | Files | Evidence |
|---|---|---|---|
| S02 workflow/worker/wrangler patch | `docs/handoffs/2026-12-14/S02-S03-integration.patch`, sha256 `415aa811f02e925a7088dc5967e866ef88508e60e6d7f1c2bade0bd9c3355138` | `attest.yml`, `deploy.yml`, `pages.yml`, `tests.yml`, `SECRETS.md`, `docs/release-guards.md`, `worker/index.js` (reserved paths 404 before `ASSETS.fetch`, #555), `wrangler.jsonc` (build runs the release-assets publish check), five tests, new `test/worker-internal-paths.mjs` | `git apply --check` clean; workflow-guards 75/75 with no known gaps |
| Exact-version pin comments | #574 follow-up | `pages.yml`: checkout `# v4.4.0`, upload-artifact `# v4.6.2` | `scripts/action-pins.mjs`: 66 references pinned with exact versions; `test/action-pins.mjs` 18/18 with `PENDING` empty |
| known-failures repair | main was crashing after #683 retired the job-matrix allowances | `test/known-failures.mjs`: mutation and retirement cases moved to `provider-scenarios` | 35/35 |
| 20 runner lines | #200 requests | `test/run.mjs` 255 → 266 suites, `test/manifest.json` | manifest: 299 entries agree with the tree (266 runner, 26 workflow-step, 4 helper, 3 deferred) |
| Contract index | #200 | 15 requested → main, 10 run.mjs entries added | `scripts/contract-index.mjs`: agrees with the tree; `test/contract-index.mjs` 112/112, base 4f50091a: 37 unchanged, 0 added |
| Size ratchet | #532 | `docs/worker-entry-ratchet.json`, `test/worker-entry-ratchet.mjs`, runner line | 8/8; limit 3343 lines, 78 top-level functions |

Runner lines added (in order): access-refusals-worker, portfolio-sources, dependency-graph, non-evm-coverage, legacy-model-cards, test-manifest, known-failures, crypto-known-answers, action-pins, ci-verdict, preview-consent, pages-outcome, workflow-guards, internal-paths, worker-internal-paths, worker-entry-ratchet, publishers, ci-baseline, attest, release-ledger.

### Deferred, owner decision

| Item | Why not applied | Decision needed |
|---|---|---|
| `S01-572-ci-verdict.patch` (single `ci.yml` verdict job), branch `claude/dreamy-ritchie-3nevrw-s01-handoff` @ `8c47d731` | S02's patch, applied here, adds per-workflow "Tests result" and "Pages result" aggregate jobs (#78). Both designs answer "one required check", and applying both gives two competing verdicts. | OWNER-78-1: which names become required on main. If "Tests result"/"Pages result", retire the `ci.yml` patch and keep `scripts/ci-verdict.mjs` as a library. If one `ci.yml` job, apply the S01 patch and drop the two aggregate jobs. **Decided 2026-12-15:** `CI verdict` (#698) is the single required check. "Tests result" and "Pages result" stay as workflow-internal aggregates and are not marked required. |
| Wiring `/api/v1` into `worker/index.js` | `test/contract-index.mjs` records that the entry does not hand `/api/v1` to the dispatcher; the 47 v1-dispatch checks pass against the module. Wiring changes what production serves. | Owner go-ahead for exposing the declared v1 routes (typed disabled responses are already tested in `v1-dispatch`). |

### Still requested, not registered

`admin-health-ui` (browser step), `chain-credentials` (#360), `endpoint-enrollment` (#359), `enrollment-actions-conformance` (#434), `migration-readiness-scenarios` (CLI), `owner-lifecycle` (#358), `roles` (#292), `step-up` (#340). These arrive with #359 or are CLI/browser steps; they stay `requested` in the contract index.

## Snapshot PRs: overlaps and order (task 3)

Heads read on 2026-12-15:

| PR | State | Head | Files | Shared-file overlap with this branch | Other overlaps |
|---|---|---|---|---|---|
| #359 source enrollment | open | `204ded0e` | 1023 (77 commits behind main) | all four workflows, `SECRETS.md`, contract index, manifest, action-pins, known-failures, pages tests | every other snapshot PR |
| #645 S09 #621 | open | `ad800c8d` | 12 | none | #359 (12 files, same paths) |
| #670 S08 | draft | `62804a04` | 79 | none | #359 (39 files) |
| #678 S11 table | draft | `79b04c76` | 11 | none | #359 (4 files) |
| #681 attestation | draft | `29462abc` | 23 | `attest.yml`, `SECRETS.md`, contract index, `docs/release-guards.md`, manifest, `pages-pipeline`, `workflow-guards` | #682 (`build-site.mjs`, `loadtest/run.mjs`, `pages-pipeline`) |
| #682 CI repairs | open | `e8b4a392` | 18 | `test/run.mjs` (adds `build-isolation`), `pages-pipeline` | #681, #684 (`run.mjs`) |
| #684 outage/embed | open | `ebb3a67b` | 21 | `test/run.mjs` (one description edit) | #682 |
| #685 (outside snapshot) | open | `83ebd0b8` | 16 | `worker/index.js` (+3 lines), `pages-pipeline` | — |
| #686 (outside snapshot) | open | `a5711d8d` | 1 | none | — |

Migrations: #359 adds exactly its reserved slots 0029–0031, 0033, 0035; its copies of 0017–0042 are byte-identical to main, and `scripts/migration-candidates.mjs 359` passes every step against this branch. #670 adds no migration file yet (it reserved 0045–0052). No two open PRs claim the same slot.

Proposed integration order (each step rebases on the previous merge; nothing here merges anything):

1. This branch: it changes the shared files (runner, manifest, contract index, workflows) that the others then rebase onto.
2. #645, #678, #686: no shared-file overlap with each other or with step 1. #686 must add a manifest entry for `test/account-matrix.mjs` (deferred lane, with a SUITES request) or test-manifest fails after merge. #678's SUITES requests (data-table, table-markup-baseline, the data-table-a11y browser step) come to session 03 afterwards.
3. #684, then #682: both touch `test/run.mjs` on different lines (one-line conflicts at most). #682 adds the `build-isolation` runner line without a manifest entry; add `{"id":"build-isolation",…,"lane":"runner"}` before merge. #682 also carries the #575 temporary-path fix (`fs.realpathSync` for `isMain` in `migration-d1-limits.mjs`); compatible with this branch.
4. #681: rebase after steps 1 and 3; it shares `attest.yml`, `SECRETS.md` and `docs/release-guards.md` with the S02 patch and three files with #682.
5. #685: rebase; it grows `worker/index.js` by 3 lines, so either extract 3 lines or add a history entry with a reason and `#685` to `docs/worker-entry-ratchet.json`.
6. #670: draft; merge main first (its branch predates 0040–0042), then add 0045–0052 when ready.
7. #359 last: 1023 files and 77 commits behind. Recommend splitting it so its migrations land in slot order, after a merge with main.

## Contract overlaps (task 4)

Still open, owners not agreed (reported by `scripts/contract-index.mjs`): source registry, observation identity, ranking-row composition, rating by identifier route, model and coverage history routes. No change in this session. Each needs one named owner on #200; the parties are #359 (registry, observations), #670 (model registry, history routes) and #684 (ranking rows).

## Migration slots (task 5)

| Slot | Holder | State |
|---|---|---|
| 0001–0028, 0032, 0034, 0036–0042 | main | shipped (immutable) |
| 0029, 0030, 0031, 0033, 0035 | #359 | in PR, checked by `migration-candidates.mjs` |
| 0043 | #649 | reserved |
| 0044 | #663 | reserved |
| 0045–0052 | #670 (S08) | reserved, no file yet |
| next free: 0053 | — | S13 asked for slots for portfolio tables and `registry_dependency_edges` (#517); not allocated until S13 names the tables. Proposed: 0053 portfolio tables, 0054 `registry_dependency_edges`. |

## Task status

| # | Task | Status | Evidence / remaining |
|---|---|---|---|
| 1 | Contract index, claims, reservations | done on branch | 112/112; 15 promoted, 10 added; open overlaps listed above |
| 2 | Integration register | done | this file |
| 3 | Snapshot PR reconciliation | done (proposal) | order above |
| 4 | Contract overlaps | documented | five overlaps still need owners |
| 5 | Migration slots | done | table above; 0053+ proposed for S13 |
| 6 | Immutability vs trusted base (#82) | verified | `CONTRACT_INDEX_BASE=origin/main`: 37 unchanged, 0 added; rename and removal named (prior S03) |
| 7 | Populated upgrade compares values (#594) | verified | `migrations-order` 71/71 |
| 8 | Populated fixtures (#594) | verified, no new fixture | covered by `migrations-order` fixtures; adding relationship cases for 0040–0042 remains |
| 9 | Local D1 ledger tests (#595) | verified | `migration-ledger` 57/57 including real `wrangler d1 migrations apply --local` |
| 10 | Failure atomicity and recovery (#595) | partly | offline cases pass in `migration-ledger`; interrupted remote apply rehearsal is owner-only; the 0017 A/B/C decision is still open |
| 11 | 0017 baseline (#575) | verified | `migration-d1-limits` 16/16; #682's `realpathSync` fix is compatible (order step 3) |
| 12 | Schema-readiness attestation (#550) | verified, not wired | `schema-readiness` 31/31, `worker-release-contract` 96/96. `S03-550-deploy.patch` waits for owner choices: evidence source, maximum age, first manifest |
| 13 | Stale approval evidence (#550) | blocked on the same owner choices | |
| 14 | Additive API vs legacy (#562) | verified | `api-legacy-additive` 54/54, including the served `{ subject_type, subject_id }` shape |
| 15 | Single v1 dispatcher | module done, not wired | `v1-dispatch` 47/47; wiring is an owner decision (see Deferred) |
| 16 | API-boundary changes | verified | `v1-dispatch` 47/47, `access-classes` 39/39, `access-refusals-worker` 46/46, `worker-internal-paths` 16/16 |
| 17 | Pending registrations and workflow changes | done on branch | 20 runner lines, S02 patch; remainder listed above |
| 18 | Restore rehearsal (#531) | not started | needs the ten-class table and an offline one-command rehearsal that refuses production; next session |
| 19 | `worker/index.js` extraction (#532) | ratchet added; no slice moved | `worker-entry-ratchet` 8/8 |
| 20 | Combined candidate | see test receipts | |

## Test receipts (local, Node 22, offline, net guard on)

| Command | Head | Result |
|---|---|---|
| `npm test` | `c7ea61f5` | 265/265 suites, 14112/14112 checks (the ratchet, added at `dabd70ba`, is the 266th suite: 8/8 standalone) |
| `node test/worker-entry-ratchet.mjs` | `dabd70ba` | 8/8 |
| `migrations-order` · `migration-ledger` · `migration-d1-limits` | `c7ea61f5` | 71/71 · 57/57 · 16/16 |
| `schema-readiness` · `worker-release-contract` · `api-legacy-additive` | `c7ea61f5` | 31/31 · 96/96 · 54/54 |
| `access-classes` · `v1-dispatch` · `contract-index` | `c7ea61f5` | 39/39 · 47/47 · 112/112 |
| `scripts/migration-candidates.mjs 359` | `dabd70ba` | every step passes |
| Each newly registered suite standalone | `c7ea61f5` | all pass (e.g. workflow-guards 75/75, release-ledger 123/123, publishers 108/108) |

Not run here: the Jekyll site build and browser evidence (the Pages workflow runs them on the PR), and any remote D1.

## Owner actions (not done by this session)

1. OWNER-78-1: choose the required check names (Deferred table). Then either retire or apply the S01 `ci.yml` patch.
2. #550: evidence source, maximum age, first manifest; then apply `docs/handoffs/2026-12-14/S03-550-deploy.patch`.
3. #595: the 0017 decision (A/B/C) and an interrupted remote-apply rehearsal on a non-production database.
4. Production D1: pending migrations are applied by the owner only. Any dashboard inspection is read-only, done by the owner or an authorized browser operator, and its result posted to #200 without account identifiers.
5. Wiring `/api/v1` into the entry file.
6. Name an owner for each of the five open contract overlaps.

## Resume

1. `git fetch origin && git checkout claude/dreamy-ritchie-3nevrw-s03-integration && git merge origin/main`; rerun `node scripts/test-manifest.mjs`, `node scripts/contract-index.mjs` and `npm test`.
2. Read the #200 comments after the queue post for new requests; register them in the recorded order.
3. Follow the integration order above as PRs merge; after each, re-run `node scripts/migration-candidates.mjs 359` and the manifest validator.
4. Start #531: draft the recovery-objective table and an offline restore rehearsal script that refuses a production target.
5. Begin #532 slices, lowest risk first, lowering `docs/worker-entry-ratchet.json` with each.
