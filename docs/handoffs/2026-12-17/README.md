# Handoff patches, 2026-12-17 (S15 → S03, #550)

`docs/handoffs/2026-12-14/S03-550-deploy.patch` no longer applies to main. Its last hunk fails at `deploy.yml:475`, because the "Last verified release" step was rewritten after the patch was made. These files replace it. Nothing here changes `deploy.yml` on any branch.

| File | sha256 | Applies to | What it does |
|---|---|---|---|
| `S03-550-deploy.patch` | `09dd37fe…64f2` | main `43a3cc29` | The 14 Dec patch, rebased: `candidate` runs the gate on `release/d1-evidence.json` with `--require`; `upload` re-checks the same evidence after approval with `--expect-sha256`; the release record gets the evidence hash and capture time. **New:** `D1_EVIDENCE_MAX_AGE_HOURS` defaults to the owner's 24 h (`vars.D1_EVIDENCE_MAX_AGE_HOURS \|\| '24'`, decision of 2026-12-16 on #550). The 14 Dec patch read an unset variable, so every deploy would have stopped as `unconfigured`. |
| `S03-550-release-record-test.patch` | `f3e92d78…4313` | main `43a3cc29` | `test/release-record.mjs` pinned the old `READY_THROUGH` variable. The patch replaces that check with four: manifest with `--require` and no `D1_SCHEMA_READY_THROUGH`; the 24 h default, twice; the re-check in `upload` before the upload; the evidence in the release record. |
| `S03-readiness-deploy.patch` | `13f7163e…be2d` | after `S03-550-deploy.patch` | #952's `docs/handoffs/2026-12-16/S03-readiness-deploy.patch` rebased onto the patch above, with the same 24 h default. It needs #952's gate flags (`--candidate-commit`, `--artifact-manifest`), so apply it only after #952 merges. |

Verified in a scratch worktree of this branch with the first two patches applied: `release-record` 207/207, `workflow-guards` 76/76, `worker-release-contract` 96/96, `release-evidence` 431/431, `release-ledger` 124/124, `ci-verdict` 76/76, `action-pins` 24/24, `pages-workflow` 87/87, `release-candidates` 86/86. With only the test patch applied, `release-record` fails its 4 new checks (203/207). The third patch was checked with `git apply --check` only.

**Applying the first patch blocks every deploy until the owner commits `release/d1-evidence.json` through a reviewed PR.** Today the gate answers `missing`, exit 1. The steps to produce the file are on #550 (owner decision, 2026-12-16).

Order: (1) the owner's manifest PR, (2) `S03-550-deploy.patch` with `S03-550-release-record-test.patch`, (3) once #952 merges, `S03-readiness-deploy.patch`.
