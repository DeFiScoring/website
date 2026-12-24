# Release guards: preview states, current-main checks, required checks

Internal runbook for #78, #134, #569 and #582. It covers both publishers:
the Worker (`.github/workflows/deploy.yml`, owner runbook in
`docs/release-publisher.md`) and the static site on Cloudflare Pages
(`.github/workflows/pages.yml`, migration plan in `docs/pages-migration.md`).

> **Status.** Live. `test/workflow-guards.mjs`
> keeps `KNOWN_GAPS` empty: a workflow change that undoes a guard fails it.

## 1. Pages preview states

Each Pages run ends in exactly one state. The last job, **"Pages result"**,
runs `scripts/pages-outcome.mjs` on `toJSON(needs)`. It writes the state to
the run summary and fails only for a real failure. The preview job
re-checks consent with `scripts/preview-consent.mjs`.

| State | Event | When | Uploaded? | Job | Promotable |
|---|---|---|---|---|---|
| `disabled` | PR | no `pages-preview` label, or the repository variable `PAGES_PREVIEWS` is not `true` | no | green | no |
| `skipped-fork` | PR | the head is in another repository; forks never receive secrets | no | green | no |
| `withdrawn` | PR | the PR was closed (its closing run cancels a pending approval) | no | green | no |
| `not-configured` | PR | requested, but `pages-preview` holds no `CLOUDFLARE_PAGES_API_TOKEN` | no | green | **no**: not a code failure, and not a preview either |
| `failed-checks` | PR | build, parity or intent failed or was cancelled | no | red | no |
| `failed-upload` | PR | the preview job failed: consent withdrawn, artifact mismatch, or Wrangler failed | consent and artifact: no; Wrangler: unknown | red | no |
| `uploaded-unverified` | PR | uploaded; verification did not run or did not finish | yes | red | no |
| `failed-verify` | PR | uploaded; `verify-pages.mjs` failed (wrong commit, a bound API, a non-Pages host, ...) | yes | red | no |
| `verified` | PR | uploaded and verified on the immutable URL and the `pr-<n>` alias | yes | green | no: a PR preview is a merge-ref build; main promotes its own release candidate (below) |
| `superseded` | push | main's head is a newer commit (early or late check, §2) | no | green | — |
| `not-published` | push | build/parity failed, main's head could not be read, or a pre-upload check failed (the promote check included) | no | red | — |
| `candidate-failed` | push | the release candidate `rc-<sha12>` failed to upload or did not pass `verify-pages.mjs`; nothing was promoted (#81) | candidate: maybe; production: no | red | — |
| `outcome-uncertain` | push | the upload step failed or was interrupted | maybe | red | — |
| `published-unverified` | push | uploaded; verify-production failed or did not run | yes | red | — |
| `published-verified` | push | uploaded and verified | yes | green | — |

A missing token in `pages-production` stays a failure (`candidate-failed` at
the release-candidate upload, or `not-published` at production): a push to
main must not go quietly unpublished.

### Verify, then promote (#81)

A push to main uploads the build's artifact twice, and the second upload
happens only after the first one verified:

1. `rc` (in `pages-production`): artifact re-check, then
   `scripts/pages-promote.mjs branch` names `rc-<first 12 hex of the
   revision>`, then the upload to that **preview** branch. Previews carry no
   bindings.
2. `verify-rc` (no secret, no environment): the deployment record, then
   `verify-pages.mjs --api unbound` on the candidate's immutable URL, then
   `pages-promote.mjs verified` hands over revision, branch, digest,
   deployment id and evidence `<branch>/<deployment id>`.
3. `production` (in `pages-production`, only if `verify-rc` succeeded):
   artifact re-check, then `pages-promote.mjs check` (same revision, same
   digest as the verified candidate), then the late current-main check, then
   the upload to the production branch, whose Pages commit message names the
   candidate (`verified as <rc branch>/<deployment id>`). The candidate's
   smoke record is the artifact `pages-candidate-verify-<attempt>`.
4. `verify-production`: unchanged, two steps (immutable URL, then alias).

Model, limits and owner steps: `docs/release-promote.md`.

### Consent re-check (#569)

A requested preview waits for the `pages-preview` reviewers. When the job
starts, before `npm ci` and before any step that sees the Pages token, step
"Pre-upload — the PR still asks for this preview" runs the **base branch's**
`scripts/preview-consent.mjs`. It uses the job token, with `pull-requests:
read` only, and reads `pulls/<n>` and `commits/<base-ref>`. It stops the job
with `consent withdrawn (<code>) … nothing was sent` for any of these:

| Code | Meaning |
|---|---|
| `unreadable` | the PR or the base tip could not be read, or is not a 40-hex commit |
| `closed` / `merged` | the PR is no longer open |
| `fork` | the head is not in this repository (a deleted fork counts) |
| `label-removed` | `pages-preview` is gone. Exact and case-sensitive: `Pages-Preview` is not consent |
| `head-moved` | the PR head is not the head that was built |
| `base-retargeted` | the PR now targets another branch |
| `base-moved` | the base branch tip is not the base the build merged onto |

Removing the label or closing the PR also starts a run in the PR's
concurrency group. That run cancels one still waiting for approval, so the
re-check is the second line of defence.

`edited` is deliberately not a trigger. Every title or body edit would
cancel a pending approval, and it would post skipped checks for the same
head, which can hide a red "Build site". Retargeting is caught by
`base-retargeted` instead.

Open decision (#569): `base-moved` is strict. Any merge to main while a
preview waits withdraws consent, and the PR needs a new run: push, or
remove and re-add the label (both build a new merge commit on the current
main). The comparison is against the commit the build merged onto (the
merge commit's first parent, `needs.build.outputs.merged_onto`), never the
event's `pull_request.base.sha`. That field is the base tip when the PR head
last changed and goes stale with every merge to main, so it would withdraw
consent for every PR opened before the last merge, and re-adding the label
would not help. A looser rule, such as accepting a moved base
when the merge commit's tree is unchanged, is the owner's call.

`verify-preview` checks out the base SHA, so a PR cannot change the script
that judges its own preview.

Limit: on `pull_request` the workflow file comes from the merge commit, so a
same-repository PR can edit the workflow and drop the re-check. The control a
PR cannot edit is the required reviewers on `pages-preview` (OWNER-134-1).

## 2. The two current-main guard points (#582)

Both publishers check that the commit is still main's head twice. The first
check runs before the environment is requested; the second runs right before
the upload, after any wait in the environment.

| | Early (no environment, no secret) | Late (inside the environment, before the token step) |
|---|---|---|
| Worker | `deploy.yml` job `candidate`, step `head` | `deploy.yml` job `upload`, step `current` |
| Pages | `pages.yml` job `current` ("Still the current main"), step `head` | `pages.yml` job `production`, step `current` |
| Newer head | exit 0, output `superseded=<head>`; the environment job is skipped | exit 0, `superseded=<head>`; the credential and upload steps are skipped and verification does not run |
| Head unreadable (`gh` error, or anything that is not 40 hex, such as `null`) | exit 1: fails closed, nothing uploaded | exit 1: fails closed, nothing uploaded |

Both cases are green and end as `superseded`. Neither uploads anything,
and verification never runs for a superseded commit. `test/workflow-guards.mjs`
executes all four steps with a stand-in `gh` and Wrangler: same head, newer
head, `gh` failure, `null`, and a late approval where the first check
passes and the head then moves (zero Wrangler calls).

`scripts/ci-baseline.mjs` (`pagesOutcomes`) counts Pages push runs as
published, superseded, not-published or failed. Runs from before the split
that failed at "Pre-upload — still the current main" (for example 49277557274,
49266282015 and 49263247562) are counted as superseded and marked `legacy`.
The jobs API cannot tell them apart from an unreadable head.

### A deployment record is not publish evidence

GitHub records a deployment when a job **enters** an environment, before
any step runs. If main moves while the job waits for `production` or
`pages-production`, the late check skips the upload, but the deployment
record stays. It can read "success", with the environment URL.

The early check keeps most superseded runs out of the environment, so they
leave no record. A run overtaken during the wait still does. Do not count
`production` or `pages-production` deployments as releases. Publish
evidence is:

- **Worker:** the run's `release-record` artifact (end state `published-verified`
  or `verify-rerun-passed`), and `/health` `release` plus `/release.json` `sha`
  on production;
- **Pages:** the "Pages result" state `published-verified`, and `release.json`
  `sha` on `defiscoring-web.pages.dev`.

## 3. Required checks and secret-bearing jobs (#78)

- Required check: **`CI verdict`** (`ci.yml`, #698) is the single required
  status check on `main` (owner decision, 2026-12-15, #78). The Pages build
  and parity must reach it as a `ci-verdict.json` prerequisite; the wiring
  is an S03/#698 requirement in `docs/release-promote.md` §4.
- Workflow-internal aggregates, **not** required checks: **"Tests result"**
  (tests.yml) and **"Pages result"** (pages.yml). Each runs `if: always()`
  and needs every other job in its workflow, so a job added later and left
  out of `needs` fails `test/workflow-guards.mjs`. "Tests result" fails on
  any job that did not succeed. "Pages result" fails only for the failing
  states in §1.
- Only four jobs hold a secret:

  | Workflow | Job | Environment |
  |---|---|---|
  | deploy.yml | `upload` | `production` |
  | pages.yml | `preview` | `pages-preview` |
  | pages.yml | `rc` | `pages-production` |
  | pages.yml | `production` | `pages-production` |

  No other job names an environment. In each of the four, every guard
  step precedes every step whose env holds the token.

  One non-publisher secret: `ATTEST_HEARTBEAT_URL` (#573), read only by the
  "External attestation heartbeat" step of the `attest` job in attest.yml,
  which runs on the schedule after the evidence files and their upload
  succeeded. It is a ping URL, not a deploy credential; it names no
  environment. `test/workflow-guards.mjs` and `test/release-ledger.mjs` pin
  that one step and refuse any other secret in attest.yml.
- Every third-party action is pinned to a 40-hex SHA with its version in a
  comment. The one exception on main, `ruby/setup-ruby@v1` in tests.yml, is
  pinned by the S03 patch.
- No workflow grants a write permission, and none runs on
  `pull_request_target`. attest.yml alone runs on `workflow_run`, as a
  read-only observer of "Deploy to Cloudflare" on `main`: no event field in a
  shell, no checkout of the triggering head, read permissions only, and no
  secret in any job that can run on that event (the heartbeat's `attest` job
  is gated to `schedule` and `workflow_dispatch`).
- **CI verdict (#572).** For pull requests and merge-queue commits the one
  aggregate is "CI verdict" in `.github/workflows/ci.yml`, which calls
  tests.yml and security-quality.yml and reads both through `needs`. Rules:
  `.github/ci-verdict.json`; fixtures: `test/ci-verdict.mjs`. No secret is
  passed to the called workflows, so fork and Dependabot pull requests run
  the same credential-free jobs, including the Worker dry-run (#131).
- **Validation evidence (#571).** The deploy `test` job, both Tests jobs and
  the Pages build write `scripts/validation-evidence.mjs` records: full commit
  SHA, `package-lock.json` sha256, Node, runner image, run id and attempt,
  suite and check totals, each prerequisite and each browser script with its
  result, and a digest of all of it. The file is create-only and uploaded
  without `overwrite`; its digest is a job output. Deploy `build` downloads
  the record by artifact id and refuses to stamp or build unless it names
  `$GITHUB_SHA`, this lockfile, this run, the attempt whose test job passed,
  every runner suite, and only successes. The Pages build checks its own
  record against the build revision before `dist/` is built. The Worker
  upload receipt names the digest. The deploy's `browser` job calls
  `tests.yml` with `scope: site`, so every pull-request browser script runs on
  the commit being deployed, and `build` refuses to start unless each one is
  in that job's evidence as passed. Not yet done: the duplicate `npm test`
  runs are not removed (phase 2).

## 4. Owner actions

- **OWNER-78-1** (after `.github/workflows/ci.yml` has merged and shown one
  green and one red pull request): Settings → Rules → Rulesets → new branch
  ruleset on `main`. Require the single status check **"CI verdict"**, source
  GitHub Actions (#572), instead of individual job names: on a pull request
  those are prefixed by the calling job ("Tests / …", "Security and quality /
  …") and some are skipped by design. Block force pushes and deletion. The
  proposed policy, with the owner's open decisions, is
  `docs/branch-policy.json`; `node scripts/branch-policy.mjs compare` checks
  the result offline (docs/release-publisher.md step 2). The Pages
  build, its publish list and parity are inside the verdict through the
  browser job of `tests.yml` (#572); only the preview upload is not.
- **OWNER-78-2:** environment `production` → deployment branches `main`
  only. Keep the Worker token there, then delete the repository-level secret
  of the same name.
- **OWNER-134-1 / OWNER-569-1:** `CLOUDFLARE_PAGES_API_TOKEN` exists only as
  an environment secret in `pages-preview` and `pages-production`.
  `pages-preview` has required reviewers; `pages-production` is limited to
  `main`. Record the rotation owner and date in SECRETS.md §4a.
- **OWNER-134-2:** Pages project `defiscoring-web` → Settings → Bindings →
  Preview: no service, D1, KV or R2 bindings.

## 5. Rehearsals for the owner

Each needs credentials or admin rights this repository does not have. Paste
run URLs and the "Pages result" lines into the issue. Never paste a token,
an account id or a personal hostname.

- **R134-a (token scope).** In a local shell holding the Pages token only,
  try to upload a Worker version, for example
  `npx wrangler versions upload` against a throwaway Worker name. It must be
  refused with an authentication or permission error. Record the error
  class in #134. This is the only proof of scope, and nothing in the
  repository can stand in for it.
- **R134-b (not-configured).** After the patch, temporarily remove the
  secret from `pages-preview` and label a throwaway same-repository PR
  `pages-preview` (with `PAGES_PREVIEWS=true`). Expected: the Preview job
  is green, its summary says `not-configured` and names `pages-preview`,
  Wrangler never runs, and "Pages result" is `not-configured` (green). Put
  the secret back afterwards.
- **R134-c (verified).** With the secret in place, the same PR gives
  "Pages result" = `verified`. The verify logs show the immutable URL and
  the `pr-<n>.defiscoring-web.pages.dev` alias, each 8/8.
- **R569 (consent).** On a throwaway same-repository PR with the label,
  leave the approval pending, then run each case:
  - A: remove the label. The pending run is cancelled by the `unlabeled`
    run, whose intent is `disabled`. If you approve the old run before it
    is cancelled, it fails at "Pre-upload — the PR still asks for this
    preview" with `label-removed`.
  - B: re-add the label, leave it pending, then close the PR. The run is
    cancelled, or fails at consent with `closed`.
  - C (optional): re-open, leave it pending, merge another PR into main,
    then approve. Consent fails with `base-moved`.

  In every case, check that no "Upload to Pages" step ran and that no new
  `pages-preview` deployment exists for the merge SHA.
- **R582 (superseded).** No credentials beyond normal merges. When several
  PRs merge to main in quick succession, the overtaken Pages push runs show
  "Still the current main" with a superseded notice, production skipped,
  and "Pages result" = `superseded` (green). Confirm that no new
  `pages-production` deployment exists for those SHAs:
  `gh api "repos/DeFiScoring/website/deployments?environment=pages-production"`.
  The same burst shows the Worker's `candidate` job marking older commits
  superseded.

## 6. Tests

| Suite | Covers |
|---|---|
| `test/preview-consent.mjs` | every consent code, as a rule and through the CLI against a loopback REST stand-in |
| `test/pages-outcome.mjs` | every end state in §1, including malformed input (exit 2) |
| `test/workflow-guards.mjs` | §2 executed, §3 static, plus the consent and not-configured paths executed; `KNOWN_GAPS` holds what main lacks. Run by hand: it is not yet in `test/run.mjs` or any workflow, so CI does not run it; its runner line is pending on #200 |
| `test/ci-baseline.mjs` | `pagesOutcomes` on job lists shaped like real runs |
| `test/lib/workflow-step.mjs` | helper: runs a workflow step or job offline with stand-in `gh`, `wrangler` and `npx` |
