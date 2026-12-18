# S29 — release pipeline and Cloudflare migration: verification record (2026-12-18)

Session `DFS-20261218-S29`. Claim: #200 comment 7826871845.
Base: `main` @ `a3d0bfdc` (rebased from `2e6340fa` during the session).
Read-only against GitHub (REST) and the repository. Nothing was deployed, dispatched, or changed in GitHub or Cloudflare settings.

## What this session changed

| Change | Issue | Where |
|---|---|---|
| Settle checks judge the release the deploy run published (`scripts/settle-verdict.mjs`, its test, the `settle` job steps in `attest.yml`). Written by S15 (`2a9272ca`, 17 Dec); never reached `main` because it was pushed after #874 merged. Carried unchanged, with attribution. | #548 | this PR |
| A hand-off patch bringing S01's #698 up to date with `main`. **Withdrawn:** #698 merged on 18 Dec at 09:06 UTC (`11f428a6`), so the patch was removed from this PR. | #78, #131, #549 | — |

### Why the #548 change is needed now (live evidence)

| Time (UTC, 17 Dec) | Record | What it shows |
|---|---|---|
| 23:13 | Deploy run 50180856677 (`1c877b95`) | `candidate` success, **`upload` skipped** (main had moved on), `verify` skipped, run concluded `success` |
| 23:13 | Deploy run 50180883595 (`a0141620`) | `upload` 23:32, `verify` success: `published-verified` |
| 23:26 | Attest run 50182266116, `Settle check +5 min` after run 50180856677 | **red**: `production release is behind: both report 50ad75e859ba … 15 commit(s) not deployed` |
| 23:33 | same run, `Settle check +30 min` | green (`a0141620` was serving by then) |

The run that triggered the red check published nothing. Replayed through the CLI with the same inputs:

```
node scripts/settle-verdict.mjs --upload skipped --released 1c877b95… --attestation att.json --run 50180856677
→ not-published, exit 0
```

The counterfactual, in which the same run had uploaded and production was older (GitHub compare `1c877b95...50ad75e8` = `behind`), gives `displaced`, exit 1. So real displacement is still caught.

### Checks run (Node 22.23.5)

| Check | Result |
|---|---|
| `test/settle-verdict.mjs` | 36/36 |
| `test/attest.mjs` | 68/68 |
| `test/test-manifest.mjs` | 25/25 |
| `test/workflow-guards.mjs` | 76/76 |
| `test/action-pins.mjs` / `action-compat.mjs` | 24/24 / 33/33 |
| `test/dependabot-config.mjs`, `security-quality.mjs`, `script-paths.mjs` | 45/45, 39/39, 6/6 |
| actionlint 1.7.7 on all workflows (branch and `main`) | clean |
| `npm test` (full runner, branch on `a3d0bfdc`) | 358/359 suites, 18,997/18,998 checks; the one failure is `changelog` below, same on `main` |
| `test/changelog.mjs` | 121/122, **failing on `main` too**: `574-checkout-v7.md` and `574-dependency-review-v5.md` are two notes for #574 (from #974 and #976). Reported to S03. |

### #698 (merged 18 Dec, 09:06 UTC)

#698 merged as `11f428a6`, after this record was first written. `ci.yml` now reports `CI verdict` on pull requests and `merge_group`, and `docs/branch-policy.json` is on `main`. Before it merged, this session checked #698 with `main` merged in: ci-verdict 78/78, branch-policy 26/26, pr-readiness 25/25, actionlint clean. Still S03's step: Pages `build`/`parity` in a reusable `pages-checks.yml` inside `verdict.needs` (#908).

## Live state of the ten issues (read 2026-12-18 ~01:30 UTC)

| Issue | Met on `main` | Still open | Holder |
|---|---|---|---|
| #78 | Every action pinned to a full SHA; upload only from `refs/heads/main` (job `if` and an in-step guard); `deploy-production` concurrency, `cancel-in-progress: false`; upload job has `environment:`; build runs with `CLOUDFLARE_API_TOKEN: ''`; `npm run deploy` refuses | `CI verdict` exists (#698, merged 18 Dec); owner: mark it required in a ruleset, `production` environment restricted to `main` | owner |
| #79 | Node build (`scripts/build-site.mjs`) is the Pages builder | Jekyll retirement (#918 draft); owner: Workers Builds build command, GitHub Pages source = None | S02R (#918), owner |
| #80 | Route matrix and Pages router on main | `env.staging` waits on owner staging resources; SIWE host binding and preview isolation in #918 | S02R (#918), S03, owner |
| #81 | Pages builds once, records a digest, uploads to production and verifies (main run 50180883679: production upload and verify success, `Pages result` success) | **Verify-then-promote is not on main**: production upload still happens before any preview verification. `S02R-pages-promote.patch` (#908) | S03 / S02R (#908), owner rehearsal |
| #84 | Smoke streak, obsolete claims removed (#889) | #698 merged: owner marks `CI verdict` required | owner |
| #131 | Credential-free `wrangler deploy --dry-run` on every PR (dryrun 25/25) | `CI verdict` (#698, merged) now aggregates it; owner marks it required | owner |
| #132 | Separate `upload` / `verify` / `release-record` jobs; superseded runs record no deployment (e.g. run 50195909793: upload/verify skipped, record success) | Owner `verify_only` dispatch: **none has been run** (`deploy.yml` has no `workflow_dispatch` runs) | owner |
| #134 | `not-configured` / `skipped-fork` states; PR previews skip credentialed jobs (PR run 50198405288: preview upload skipped) | Owner: `pages-preview` token, R134-a scope rehearsal, rotation date in `SECRETS.md` | owner |
| #548 | Settle +5/+30, second-publisher finding, `npm run deploy` disabled. The last 10 `main` commits show no production-shaped Workers Builds check (the one present, on `a3d0bfdc`, names a Preview URL) | This PR (settle false alarm). Owner: paste the recorded Workers Builds configuration; 24 h of `match` (scheduled attestation still red: last six scheduled runs failed) | S29 (this PR), owner |
| #549 | — | `main`: `protected: false`, `rules/branches/main` = `[]`, rulesets = `[]` (read 18 Dec). Policy file and drift check landed with #698 (merged 18 Dec) |  owner |

### Competing publishers (current evidence)

| Publisher | State on 18 Dec | Retirement |
|---|---|---|
| `deploy.yml` (Actions) → Worker | Authorized; last `published-verified`: `a0141620` (run 50180883595) | — |
| `pages.yml` (Actions) → Pages project | Authorized; production upload without preview gate (#81) | gate via #908 |
| Cloudflare Workers Builds → Worker | Preview-shaped builds only since `580e24bb` (S15, confirmed here on the last 10 main commits) | Owner: confirm the deploy command is `npx wrangler versions upload` and paste the recorded configuration on #548 |
| GitHub Pages `pages build and deployment` | **Still runs on every main push** (16 of the last 100 main runs) | Owner (#583): Pages source = None |
| `npm run deploy` | Refuses | done |

## Owner-controlled steps (unchanged by this session)

1. **#549 / #78:** #698 has merged; Settings › Rules › Rulesets › `main`: require `CI verdict` (source GitHub Actions), branches up to date, block force pushes, restrict deletion, empty bypass. Rehearse on `protection-rehearsal` first.
2. **#78:** create the `production` environment, deployment branch `main` only, and move `CLOUDFLARE_API_TOKEN` into it.
3. **#548:** paste the Workers Builds configuration (repository, branches, build and deploy commands, variable names, active version and percentage).
4. **#132:** one `verify_only` dispatch of "Deploy to Cloudflare" on `main`; expect no `upload` job and a `verify-rerun-passed` record.
5. **#134:** `CLOUDFLARE_PAGES_API_TOKEN` in `pages-preview` and `pages-production` only; R134-a; rotation date in `SECRETS.md`.
6. **#583 / #79:** GitHub Pages source = None.
