# 2. Owner checklist: one production publisher and `main` protection

**Owner only.** No step below can be done from a pull request, and none was done while preparing this. Do the parts in order; each is safe on its own. Post outcomes (not values) on the named issue.

Full background: `docs/release-publisher.md` §3 and §9, `docs/publishers.json`. This checklist restates those steps against the state read on 2026-12-15.

## 2.0 State read on 2026-12-15 (read-only)

| Fact | Evidence |
|---|---|
| `main` is unprotected | `GET /repos/DeFiScoring/website/branches/main` → `"protected": false`; `GET …/rulesets` → `[]` |
| Workers Builds still builds production from `main` | Check run "Workers Builds: defiscoring" (app `cloudflare-workers-and-pages`) on `cabd152`: 22:12:36Z → 22:17:02Z, success |
| Actions released the same commit last that time | Deploy run 49660245281: `upload` 22:25:07–22:25:36Z, `verify` 22:25:39–22:25:54Z `PASS worker-release: cabd152`, `PASS site-release: cabd152`; end state `published-verified`, Worker version `f99a8a89…` |
| Ordering is luck, not policy | On 12, 13 and 14 Dec Workers Builds finished **after** Actions and displaced the verified version (`docs/release-publisher.md` §1) |
| GitHub Pages (legacy) still deploys every push | `github-pages` deployment for `cabd152` at 22:12:29Z |
| `npm run deploy` is already disabled | `package.json` `deploy` script exits 1 (#548 repository part) |
| Production upload already runs in environment `production`, only on `refs/heads/main` | `deploy.yml` L276–L289 |
| Only `security-quality.yml` has `merge_group` | `grep merge_group .github/workflows/*.yml` |
| No always-running verdict job on `main` | `ci.yml` exists only on PR #698 (dirty) |

## 2.0b Update 2026-12-16 00:20Z: Cloudflare API read (read-only)

Read through the Cloudflare API with the owner's connection. Only GET requests were made. Account, token and trigger identifiers are left out on purpose.

**Workers Builds configuration as it stands (this is the A1 record):**

| Trigger | Branches | Build command | Deploy command | Created / modified |
|---|---|---|---|---|
| "Deploy default branch" | include `main` | `bundle exec jekyll build` | `npx wrangler deploy` (activates the version at 100%) | 2026-04-20, never modified |
| "Deploy non-production branches" | include `*`, exclude `main` | `bundle exec jekyll build` | `npx wrangler versions upload` (uploads without activating) | 2026-04-20, never modified |

Build variable names were not read.

**Production is serving a commit that failed the release gate.**

| Time (UTC) | Event | Source |
|---|---|---|
| 2026-12-15 22:25:31 | Actions deploys `cabd152`, version `f99a8a89…`, message `deploy.yml cabd152… run 49660245281/1` | Workers deployments API |
| 23:47:01, 23:51:42, 00:10:06 | three more 100% deployments with no `deploy.yml` message (Workers Builds for later `main` merges; 00:10 matches the Workers Builds build of `4f34d3c`) | deployments API; Builds API |
| 2026-12-16 00:14:25 | **active**: version `1ac8afdb…` at 100%, no message. It comes from the Workers Builds build of `9efbc17` (merge of #892), which ran 00:07:01–00:14:28 | deployments API; Builds API |
| 00:14:25 | Actions deploy run 49680317166 for `9efbc17`: `test` **failed**, so `candidate`, `upload` and `verify` were skipped. The gate worked; Workers Builds published anyway | GitHub check runs |

The `test` failures on `9efbc17` (250/252 suites):
- `claims`: "probability of default" in `assets/js/dashboard-score.js:297` and `assets/js/risk-badge.js:39` has no register row. The text is a **disclaimer** added by #887 (#524): "Not yet validated against outcomes. It does not state a probability of default, loss or exploit." So the live wording is not a harmful claim. The lint needs a negated-context register row or a rewording.
- `build-isolation`: "clean archive" check, a consequence of the `claims` failure above.

What this shows is the #548 risk actually happening: a commit that the repository's gate refused is serving 100% of production, with no release stamp. The scheduled attestation should report `unknown-release`.

## 2.0c Change made 2026-12-16 00:36:53Z (owner-approved): Workers Builds on `main` set to upload-only

On the owner's explicit instruction ("Switch to upload only"), one field was changed through the Cloudflare API. It is the only change to an external system in this pack. Since then the owner has instructed **no further external changes**, so nothing else was or will be changed by the session.

| Field | Before | After |
|---|---|---|
| Trigger "Deploy default branch" (`main`) → deploy command | `npx wrangler deploy` | `npx wrangler versions upload` |
| Build command, branches, paths, the non-production trigger | unchanged | unchanged |
| Trigger `modified_on` | 2026-04-20 | 2026-12-16 00:36:53Z |

Effect: a `main` build uploads a version but **does not activate it**. Only `deploy.yml` (GitHub Actions) activates production. **Undo:** set the same field back to `npx wrangler deploy` (Workers & Pages → `defiscoring` → Settings → Builds → the `main` trigger).

**One race was observed.** The Workers Builds build of `580e24b` started at 00:26:49Z, under the old command, and activated version `7fa2e703…` at 00:37:21Z, 28 s after the change. That is the last activation expected from Workers Builds.

| Time (UTC) | Active version | Origin |
|---|---|---|
| 00:14:25 | `1ac8afdb…` | Workers Builds `9efbc17` (Actions `test` failed) |
| 00:27:27 | `e9099a72…` | Workers Builds `854c71d` |
| 00:31:13 | `4926745d…` | Workers Builds `f9602b6` |
| 00:37:21 | `7fa2e703…` (active at 00:40Z) | Workers Builds `580e24b`, started before the change |

Still open (owner or anyone, read-only):
- A4–A7: confirm the next Actions release ends `published-verified` and stays at 100%; confirm no "Workers Builds" activation happens on the next 5 `main` commits; 24 h of attestation `match`. At 00:40Z the Actions `test` job for `580e24b` was still running.
- Branch previews ("Deploy non-production branches", upload-only, production bindings) are unchanged. That decision (A3 b) is still the owner's.
- The deploy-token rotation (A8) is unchanged.

## 2.A Single production publisher (#548 CI01)

- [x] **A1 (prepared 2026-12-16, see 2.0b; the owner still pastes it on #548).**
- [ ] **A0 (owner decision, now). What production should serve until A3 is done.** Choose one:
  - (a) Leave `1ac8afdb` (`9efbc17`, unstamped, failed `claims`) in place. The only known failure is a lint on disclaimer text.
  - (b) Roll back to the last verified version, `f99a8a89…` (`cabd152`, `published-verified`), with Deployments → that version → Deploy, or `wrangler rollback f99a8a89-0fd1-486f-bdfd-2ca215a45480`. **The next Workers Builds run on `main` will displace it again** unless A3 is done first. The owner must also check that no migration applied after `cabd152` is required by the older code.
  - (c) Do A3 first, then fix the `claims` failure on `main` so that Actions releases a verified version. This ends the gap for good.
- [ ] **A1. Record (read-only), then paste on #548.** Cloudflare → Workers & Pages → `defiscoring` → Settings → Builds: connected repository, production branch, build command, deploy command, non-production branch builds (on/off and command), build variable **names** only. Deployments: active version id and its traffic percentage.
- [ ] **A2. Note the rollback target**: the latest `published-verified` record. On 2026-12-15 that is `cabd152`, run 49660245281, version `f99a8a89…` (re-check: `main` has moved to `722ed63`).
- [x] **A3 (production part done 2026-12-16 00:36:53Z, see 2.0c: option (b) deploy command; the branch-preview half is still open).** ~~Remove Workers Builds as a production publisher.~~ Original wording: Choose one and record which on #548:
  - (a) Settings → Builds → **Disconnect** (also ends branch previews), or
  - (b) keep the connection, set the production deploy command to `npx wrangler versions upload`, **and** turn off non-production branch builds or record why they stay (they run with production bindings).
- [ ] **A4. Release through Actions**: merge the next change, or Actions → "Deploy to Cloudflare" → Run workflow on `main`. End state must be `published-verified`.
- [ ] **A5. Verify at 0, 5 and 30 minutes**: Run workflow with `verify_only` and `commit` = the release commit. Each must `PASS worker-release` and `PASS site-release` with the full SHA. Confirm in Deployments that one version serves 100% and its message starts with `deploy.yml <sha>`. Paste the three run links.
- [ ] **A6. Repeat A5 after the following push to `main`.**
- [ ] **A7. Observe**: no "Workers Builds: defiscoring" check without a preview URL on the next 5 `main` commits, and 24 h of scheduled attestation `match` with publisher `github-actions`.
- [ ] **A8. Rotate the token**: new token with Edit Workers on the one account only, stored as an environment secret of `production`; delete the repository-level `CLOUDFLARE_API_TOKEN`; revoke the old token. (`docs/release-publisher.md` §3 steps 3 and 5.)

Undo: reconnect the repository, or restore the deploy command recorded in A1.

## 2.B Legacy GitHub Pages (#583 CI36)

- [ ] **B1.** Settings → Pages: record whether it has a custom domain and what it serves. Record on #583 whether it is **unused** or a **fallback** (with a rollback owner).
- [ ] **B2.** If unused: confirm DNS has no `github.io` record for the apex or `www`, then set the Pages source to **None**. Watch for no new `github-pages` deployment on the next push.

## 2.C `main` protection (#549 CI02)

**Decisions the owner makes first** (record on #549 and in `docs/release-publisher.md`):

| Decision | Options | Note |
|---|---|---|
| Required approvals | 0 or 1 | 35 of 35 recent merged PRs had no approving review (#549); 1 changes how work merges today |
| Up to date vs merge queue | "require branches up to date" **or** merge queue | A merge queue needs `merge_group` on every required workflow. Today only `security-quality.yml` has it; PR #698 adds it but is conflicted |
| Bypass list | none / named role | Record any exception and its reason |
| Required checks | see below | Pin each to **GitHub Actions** as source |

**Candidate required checks** (names observed on `main` `cabd152`, producer GitHub Actions):

| Check | Workflow | Recommend |
|---|---|---|
| Worker integration suite | `tests.yml` | require |
| Site build, deploy dry-run and browser checks | `tests.yml` | require |
| Build site | `pages.yml` | optional; the name is generic, pin the source |
| Parity with Jekyll output | `pages.yml` | optional |
| Source quality, Dependency review | `security-quality.yml` | PR-only; requiring them is fine for PRs into `main` |
| `build` | `deploy.yml` and GitHub's Pages workflow | **do not require** (ambiguous name) |
| Workers Builds: defiscoring | Cloudflare app | **do not require** |

Steps:

- [ ] **C1. Rehearse.** Settings → Rules → Rulesets → New branch ruleset targeting a throwaway branch (e.g. `protection-rehearsal`), enforcement Active, with the chosen rules. Open one clean PR (must merge) and one PR with an intentional failing test (must be blocked). Paste both run links on #549.
- [ ] **C2. Apply to `main`**: require a pull request; required status checks from 2.C pinned to GitHub Actions; up-to-date branches or merge queue; block force pushes and deletion; include administrators, or record the exception.
- [ ] **C3. Verify** (anyone can, read-only): `GET /repos/DeFiScoring/website/branches/main` returns `protected: true` and `GET /repos/DeFiScoring/website/rules/branches/main` lists the pull-request rule and the checks.
- [ ] **C4. Test** that an administrator's direct push to `main` is rejected, or record the exception.

Known caveat: a **skipped** job satisfies a required check; there is no always-running verdict job on `main` until #698 (CI25, #572) lands.

## 2.D #78 (protect production publication): acceptance against `main`

| #78 acceptance line | State at `580e24b` | Owner part |
|---|---|---|
| One stable aggregate check suitable for "required" | **Not on `main`.** `ci.yml` verdict job is in PR #698 (conflicted) | Choose whether to wait for #698 or require the two `tests.yml` checks now (2.C) |
| Production deploy scoped to `main`: ref guard, one concurrency group, `environment: production` restricted to `main` | Ref guard and the `deploy-production` concurrency group are in `deploy.yml` (L78, L119, L276–L289). Whether the environment's branch policy is `main`-only is **not readable** from this session | Settings → Environments → `production` → deployment branches = `main` only (6.3 A5) |
| PR checks credential-free; forks get no secrets | `tests.yml` builds and runs a dry run without credentials; Pages preview uploads use environment `pages-preview` | Confirm "Fork pull request workflows" does not send secrets (Settings → Actions → General) |
| Branch dispatch or preview cannot select production bindings | Actions: guarded. **Workers Builds non-production trigger still uploads versions of the production Worker with production bindings** | A3 (b) decision |
| Deploy token absent during build; publish verified output by hash | `build` job sets `CLOUDFLARE_API_TOKEN: ''`; upload uses the artifact digest (release record) | Token rotation A8 |
| Actions pinned to SHAs; Node reconciled | Pins: #697 merged (whole-tree pins). Node 22 in `.node-version`, used by the deploy run | none |
| No per-deploy manual approval unless the owner chooses | No required reviewers known | Decide: reviewers on `production`, yes or no |

## 2.E Not in this checklist

D1 readiness evidence (#550) is in packet [03](03-production-readiness-evidence.md). The `D1_SCHEMA_READY_THROUGH` variable is a repository setting but depends on a production migration, so it is listed there.
