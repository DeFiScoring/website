# Verification record, 2026-12-18: release evidence per component, and the ten S20 candidates

Session DFS-20261218-S20. Base `main` @ `6e55342e`. Offline. Every result here comes from synthetic fixtures or read-only GitHub REST reads. Nothing was deployed. No DNS record, publisher, database, binding, secret, workflow, environment or deployment permission was changed. No production database was read or restored.

Claim: [#200 comment 7826299307](https://github.com/DeFiScoring/website/issues/200#issuecomment-7826299307).

## 1. The defect fixed here (#584 per component)

**Reproduction before the change.** Synthetic records were built with the repository's own builders and run through the real `buildLedger` → `identifyPublisher` → `buildEvidence`. In both rows, production names commit A on both stamps.

| Records | Pages ledger current | Verdict before | Verdict after (`--static-publisher pages`) |
|---|---|---|---|
| Worker A verified, Pages A verified | `published-verified` | `verified` | `verified` |
| Worker A verified, Pages A **failed** (`production-alias` check) | `published-unverified` | **`verified`**, no findings | `attention`: `static-run-unverified`, `static-rollback-none` |

Cause: `identifyPublisher` matched `/release.json` against the Worker entries, and `buildEvidence`'s `verified` condition read only the Worker run. The Pages ledger (`ledger.pages`) was built, but nothing read it. The collector could not read Pages records at all: `pages.yml` uploads `pages-release-record`, and the collector only knew `release-record`.

Reach: not reachable today. Today the Worker's assets serve `/release.json`, so `worker` is the correct topology, and the default is unchanged. The defect becomes reachable at the Pages cutover (#81, #570 steps 2–4), which is why the topology is declared and not inferred.

## 2. Results

| Suite | Before (main) | After |
|---|---|---|
| `test/release-evidence-components.mjs` (new) | — | 36/36 |
| `test/release-evidence.mjs` | 431/431 | 431/431 |
| `test/release-ledger.mjs` | 124/124 | 124/124 |
| `test/release-record.mjs` | 204/204 | 204/204 |
| `test/deployment-evidence.mjs` | 70/70 | 70/70 |
| `test/attest.mjs` | 68/68 | 68/68 |
| `test/test-manifest.mjs` | — | 25/25 |
| Merged with open #915 (#585 option A) | — | merge-tree clean; release-evidence 441/441, release-ledger 128/128, attest 71/71, components 36/36 |
| `attest.yml` with the S20 handoff patch applied (scratch worktree) | — | workflow-guards 76/76, action-pins 24/24, ci-baseline 52/52, attest-heartbeat 8/8, YAML parses |

Failure fixtures (`test/fixtures/release-evidence-components/cases.json`, 9 cases; the suite checks that they still match the builders' output):

1. Worker topology with a failed Pages release: `verified`. This is the pre-cutover control.
2. Pages topology, both verified: `verified`.
3. A failed Pages release behind a verified Worker release of the same commit: `attention`.
4. A failed Pages redeploy of a verified commit: `attention`, with `static-deployment-unverified`.
5. A Pages upload with an unknown outcome: `attention`.
6. A partial deployment (Worker B verified, Pages B not published, site on verified A): `attention` through `production-mixed`, with `static_release.verified` true for A.
7. A served static commit with no Pages release on record: `publisher-unidentified`, naming pages.yml.
8. No Pages fetch report: `unknown`.
9. A mismatched Pages run: `unknown`.

A contrast check runs case 3 under the `worker` topology and gets `verified`. That pins the defect.

## 3. The other candidates, verified against main and not changed

| Issue | Check run here | Result |
|---|---|---|
| #586 | `report` CLI with a 2020-dated attestation; `--max-age-hours abc` | `attention`, Production `match (stale, 61032.9 h)`; `abc` exits 2. The suite covers missing, malformed and future times |
| #585 | Read the collector and #915 | Mismatch checks are on main. Option A is in open #915 and merges cleanly with this branch. The Worker `/health` field and the binding are S03's files |
| #584 | release-evidence 431/431, release-ledger 124/124 | Worker component fixed on main. The Pages component is fixed here |
| #583 | Read only | Owner decision: unpublish GitHub Pages. Nothing changed here, because retiring a publisher is owner-only |
| #573 | attest-heartbeat 8/8 | Script on main. The external check and the `ATTEST_HEARTBEAT_URL` secret are the owner's |
| #570 | pages-router 54/54, smoke 114/114; read the matrix `www` rule and the runbook | Repository half on main. The staging-host and rollback rehearsals are the owner's. The evidence half (separate Worker and Pages judgement) is done here |
| #554 | release-candidates 86/86 | Waits for the owner's per-rating record |
| #550 | worker-release-contract 96/96 | Gate on main; drafts #951/#952; deploy wiring is S03's patches; the owner's first manifest is outstanding |
| #531 | restore rehearsal, below | Rehearsed locally; #941 open |
| #563 | `parity.mjs` on empty trees, a changed JSON `as_of`, a changed `<time>` | Each exits 1 |

## 4. Recovery: rehearsed, not verified in production

Run in this session with `node scripts/restore-rehearsal.mjs` (target `local`, an in-memory SQLite database seeded from `test/fixtures/restore-rehearsal/fixture.json`):

- Status `passed`. All 7 checks passed: `immutable_hash_mismatch`, `append_only_not_enforced`, `snapshot_evidence_missing`, `audit_gap`, `credential_rerevoked`, `account_redeleted`, `billing_not_reapplied`.
- Duration 1.03 ms, with 0.52 ms to load the dump. Measured classes: 1, 2, 5, 7 and 9. Not measured: 3, 4, 6, 8 and 10.
- `--target production` is refused (`production_target`, exit 1). `--target isolated` is refused (`isolated_environment_not_approved`, exit 1).
- `test/restore-rehearsal.mjs` (23/23) and `test/reliability-restore.mjs` (20/20) cover the tampered-row and missing-evidence failure fixtures.

**What this is and is not.** It is a rehearsal on a synthetic fixture in a local runtime. It is **not** a verified production recovery. No production export was taken, no D1 copy was restored, and no Time Travel restore was run. These timings are not a recovery-time objective. Every objective in `docs/architecture/recovery.md` still reads "to be set after baseline measurement".

## 5. Owner-controlled activation blockers

1. **Pages cutover topology (this change).** At cutover steps 2–4, set the repository variable `RELEASE_STATIC_PUBLISHER=pages`. Until then it stays unset (`worker`). S03 applies `docs/handoffs/2026-12-18/S20-attest-pages-evidence.patch` first. It is harmless before the cutover.
2. **#585:** merge #915; S03 adds the version-metadata binding and the `/health` field; the next deploy activates it.
3. **#573:** create the external heartbeat check and store `ATTEST_HEARTBEAT_URL`; then exercise a missed ping.
4. **#583:** GitHub Pages: Settings → Pages → Source → None, after the read-only DNS check.
5. **#570:** a staging Pages project bound to a staging Worker with its own D1/KV; run the bound rehearsal and the rollback rehearsal.
6. **#550:** produce the first `release/d1-evidence.json` through a reviewed PR; S03 applies both deploy patches. Deploys stop until the file exists.
7. **#531:** approve the `isolated-environment` row; provision the R2 revocation bucket (#941); run a real-export restore into an isolated D1 copy; approve the objectives from that baseline.
8. **#554:** confirm the per-rating review record for the five withheld ratings.
