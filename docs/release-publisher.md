# Production publisher and release identity

This document covers who publishes `defiscoring.com`, what a release must
report, and the owner-only steps to get there. It accompanies the deploy
audit of `.github/workflows/deploy.yml`, which built on #132 and #77.
Toolchain pins (Node, Wrangler) are in `docs/release-toolchain.md`.

This file is an owner runbook. `_config.yml` excludes it from the public site,
as it excludes every `docs/*.md` file (scripts/build-site.mjs publishes
nothing under docs/).

## 1. Publishers today, and only one should be authoritative

> **Update (main `f879b98`, 2026-12-10 18:43Z).** A third publisher is
> active: GitHub Pages' built-in "pages build and deployment" workflow.
> - It deployed every push to `main` to the `github-pages` environment: run
>   #148 for `f879b98`, about 148 runs in all, with the latest deployments
>   between 17:33 and 18:43Z.
> - Where it serves is not visible from this session (the Pages API is not
>   permitted).
> - `scripts/smoke.mjs` fails `home-page` if GitHub Pages ever answers the
>   apex (`x-github-request-id`).
> - The owner should confirm in Settings → Pages that it serves no
>   production hostname, and disable it if it is unused (§9).
>
> **The first verified Actions release was displaced within minutes.** The
> timeline for #468's merge commit `18d2e08`:
>
> | Time (UTC) | Event |
> |---|---|
> | 12:07:14 | Deploy run #77 (48541906066) uploads `18d2e08` |
> | 12:07:35 | That run's `verify` passes: both markers name `18d2e08` (`published-verified`) |
> | 12:13:49 | Workers Builds publishes the same commit to production, without markers |
>
> - After that, Workers Builds made 12 more production uploads across the 34
>   `main` commits up to `f879b98` (the latest at 18:51:03).
> - Actions did not publish again: every later run was superseded, or failed
>   before upload (#111: Playwright install).
> - So production is most likely serving a Workers Builds version without
>   markers, and run #77 (`18d2e08`) is the rollback target on record.
> - Until Workers Builds stops publishing (§9), every Actions release can be
>   displaced the same way.

> **Inventory.** Every publishing path, with its role, dated state, retirement
> gate and rollback owner, is in [`docs/publishers.json`](publishers.json)
> (#583; `test/publishers.mjs` fails when a publishing workflow job, npm
> script or repository script is missing from it; the suite is
> not yet in `test/run.mjs` or any workflow, so CI does not run it; its runner line is pending on #200). The consolidated dated
> record for 2026-12-14 is
> [`docs/release-evidence-record-2026-12-14.md`](release-evidence-record-2026-12-14.md).

### The displacement repeated: 12, 13 and 14 December

Workers Builds was not turned off after 10 December, and each verified Actions
release stayed live only until the Workers Builds production build of the same
commit finished. All times UTC, from job logs, check runs and the deployments
API (read-only), plus one outside observer on 12-13 (#548).

**12 December, `39e1c61`** (#548):

| Time | Event |
|---|---|
| 16:46:02 | Deploy run 48998961450 `upload`: version `5a171e36` |
| 16:46:14 | `verify`: `PASS worker-release`, `PASS site-release` for `39e1c61` |
| 16:48:17 | "Workers Builds: defiscoring" production build of the same commit (version `0cdb8a50`, no preview URL) |
| 22:30:23 | Scheduled attestation 49034659891: `unknown-release` (`/health` `release` null, `/release.json` the HTML fallback) |

**13 December, `78727bc`** (#126, #548):

| Time | Event |
|---|---|
| 22:56:38 | Deploy run 49174813457 rolls out `78727bc` |
| 22:56:47–58 | its `verify` passes: both markers name `78727bc` |
| 22:57:19 | outside observer: `/release.json` = `{"sha":"78727bc…"}` |
| 22:57:28 | Workers Builds build of `78727bc` becomes the active version at 100 % (owner read of the dashboard) |
| 22:57:51 | outside observer: `/release.json` answers the HTML fallback |
| 23:09:12–55 | outside observer: `/health` `release: null` three times |

The same happened that evening for `75ef177` and `00a7e53` (owner read of the
dashboard, #126 2026-12-13T23:06Z), and a scheduled attestation on 12-14 at
02:02Z again found `unknown-release` (main `99b052b1`).

**14 December, main merges** (check-run `completed_at` vs the Actions ledger
receipt; which finished last is a heuristic, not proof: on `75ef177` the
check finished first and the dashboard still showed Workers Builds active):

| main commit | Workers Builds production build | Actions upload | Later by these timestamps |
|---|---|---|---|
| `99b052b1` | 00:35:46 | 00:33:47.905 | Workers Builds +119 s |
| `e17a887c` | 10:29:20 | 10:27:49.885 | Workers Builds +91 s |
| `0d62fc2b` | 10:43:48 | 10:42:43.875 | Workers Builds +65 s |
| `2bef7707` | 11:46:24 | 11:46:38.033 | **Actions +14 s** |
| `df2de95d` | 21:41:30 | 21:40:41.7 (`Current Version ID` in the upload log) | Workers Builds +49 s |

Superseded commits that Actions skipped on purpose (`0fe1600e`, `96153c4a`,
`2d0c3ac7`, `b98db5e8`, `bd5c9de5`) each still got a Workers Builds production
build. Pull-request heads still get preview builds with production bindings.

- `2bef7707`: deploy run 49277670545 verified at 11:46:59Z, and the scheduled
  attestation 49351321624 at 17:43:57Z read `match` on both markers with
  publisher `github-actions`, version `0ede4a2d`. That is the first scheduled
  `match`, and it most likely exists because Actions finished last.
- `df2de95d`: deploy run 49398245653 uploaded version `e965f02b` at 21:40:41Z
  and verified both markers at 21:40:55Z; the Workers Builds production build
  (version `ecce8e6e`) completed at 21:41:30Z. No attestation has run since, so
  what production serves after 21:41:30Z is **unobserved**; by the pattern
  above it is expected to be `unknown-release`.

So the 17:43Z `match` held only until the next merge to `main`. It is not
evidence that Workers Builds stopped publishing; §3 step 6 is still open.

The same Worker, `defiscoring`, is published by two independent systems:

| Publisher | Gate | Stamps a release identity? |
|---|---|---|
| GitHub Actions `deploy.yml` (push to `main`) | `npm test` and the toolchain test; with this change, also the credential-free build/dry-run, an asset-digest check and a stale-run guard | Yes: `--var RELEASE_SHA:<commit>` (`/health` `release`) and `_site/release.json` |
| Cloudflare Workers Builds (Git integration, check run "Workers Builds: defiscoring") | none from this repository: it builds and deploys on push | **No**: no `RELEASE_SHA`, no `release.json` |

**Evidence (read-only, 2026-12-10):**

- On `main` @ `727df06`, the GitHub deploy run (#75,
  [run 48441877551](https://github.com/DeFiScoring/website/actions/runs/48441877551))
  stopped in `npm test`. Its deploy job was skipped.
- Yet the check run **Workers Builds: defiscoring** succeeded on that same
  commit at 00:47:01Z, with Build ID `9c065b88-7216-4d03-98d3-c2269bdfeb70`,
  Version ID `58fc0123-e2d6-474d-9b56-a727dc08b82b`, and no preview URL. In
  other words, a production deploy of a commit whose test gate was red.
- Workers Builds also uploads a **preview version** for every non-`main` PR
  head, with Preview and Preview Alias URLs on `*.workers.dev`. Preview
  versions run with the **production bindings** (D1, KV, AI and secrets).
- The last successful `deploy.yml` run was #55 (`dfc1f96`, 2026-12-09 10:10Z).
  Every run from #56 to #75 failed or was cancelled.
- Production answering `release: null` at `/health`, and the home-page HTML at
  `/release.json` (the SPA fallback), is exactly what a Workers Builds version
  looks like. So that publisher is almost certainly what production serves
  now.

**A successful build is not the served revision.** The Workers Builds check
is attached to a *commit*, and it reports a build and an upload for that
commit. It does not say whether that version is what production serves. On
`main`, read-only from the check-run API:

| main commit | Workers Builds check | Version ID | Kind of upload |
|---|---|---|---|
| `727df06` | success 00:47:01Z | `58fc0123-…` | production (no preview URL) |
| `8ef5c9a` | success 00:22:01Z | `9387ee7f-…` | production |
| `f66f85a` | success 00:11:06Z | `5295a433-…` | production |
| `909473a` | success 23:56:22Z | `6a2a4982-…` | **preview only**: built while it was a PR head |
| `6c21b0f` | success 23:42:10Z | `849133d0-…` | **preview only** |
| `c347abf` | **no check at all** | — | — |

So a green check on a `main` commit can be a preview build that never served
production, and a `main` commit can have no Workers Builds record at all.
Several production uploads also land minutes apart, and the latest one to
finish wins. Only the two public markers in §2 establish the served revision.
Today they cannot, because Workers Builds versions carry neither marker.

This is evidence, not a confirmed setting. Only the owner can see Workers &
Pages → `defiscoring` → Settings → Builds and → Deployments, so step 0 below
confirms it.

**Decision recommended: GitHub Actions `deploy.yml` is the single
authoritative publisher.** Workers Builds production deploys are disabled.
Only `deploy.yml` enforces the test gate, the main-only environment and the
release identity. Keeping both means every push races two uploads, and
whichever finishes second wins.

**If the owner keeps both instead,** the following shared contract must hold
for each one, and today Workers Builds meets none of it:

1. It publishes only `main` commits that passed the required checks. In Workers
   Builds, the build command must run the gate and fail on red.
2. It stamps both identity markers with the exact commit:
   `RELEASE_SHA=<40-char sha>` and `_site/release.json` = `{"sha":"<sha>"}`.
3. Its run is followed by `scripts/smoke.mjs --sha <sha>` against production.

## 2. Release identity contract

A release of commit `C` is **identified** only when both public markers name
`C` exactly (the full 40 characters; an abbreviation does not count):

- `GET https://defiscoring.com/health` returns HTTP 200,
  `application/json`, `ok: true`, `release: "C"`;
- `GET https://defiscoring.com/release.json` returns HTTP 200,
  `application/json`, `{"sha":"C"}`.

`scripts/smoke.mjs` checks both, re-polling within a settle window. A re-poll
counts only if it is itself healthy: HTTP 200, JSON and `ok:true`. A 503, an
HTML fallback or `ok:false` never satisfies the check, even when the body
carries the right sha. The script also checks that `www.defiscoring.com`
answers `301` to the same path on the apex (worker/index.js). A failed check
exits nonzero, and the deploy run reports `published-unverified`.

The CLI does not run without the full 40-character `--sha` (exit 2): without
the expected commit the two identity checks would pass any release. In its
`--json` record a check that got no answer is kind `unreachable`, a wrong
answer kind `assertion`. A 5xx is retried like a network error; a 5xx on
every attempt is no answer (`no answer after N attempt(s): HTTP 503`), so an
edge outage reads `unknown` in the release evidence, never `attention`. A
5xx after an answer from an older release, within the settle window, still
fails `worker-release` as an assertion.

In `deploy.yml` both markers come from one build, and the build is the
candidate that passed every gate:

1. **Gate.** `test` runs `npm test`, the toolchain test and the release
   fixtures. Beside it, `browser` runs every pull-request browser check
   (`tests.yml` with `scope: site`, #571). Then `build` checks the evidence of
   both and runs the whole PR gate on the candidate itself: the
   credential-free `wrangler deploy --dry-run` (the Node site build via `build.command`,
   Worker bundle, pinned config facts), its live negative fixtures, and the
   Playwright browser checks against the built `_site`. Any failure stops the
   run before the token is in scope.
2. **Immutable candidate.** `build` stamps `release.json` with `C`, records
   the `_site` and bundle digests as **job outputs** (kept by Actions with the
   run, so no later job can change them), proves the checks left `_site`
   unchanged, and uploads `_site` as the `deploy-candidate` artifact.
3. **Upload of exactly that.** `upload` checks the downloaded artifact
   against the build job's recorded digests, not only against the manifest
   inside the artifact. It re-bundles the Worker with no credential and
   requires the same bundle digest. It requires `release.json` == `C`. Only
   then does it run `wrangler deploy --config wrangler.release.jsonc --var
   RELEASE_SHA:C`, a config with no build step, so no build tool ever runs
   with the token.
4. **Served revision.** `verify` requires both markers to equal `C`.

The fixtures for each way this can go wrong are in `test/worker-release-contract.mjs`
(run by the blocking `test` job and by PR CI):
- cancelled candidate;
- stale (superseded) candidate;
- wrong or replaced artifact;
- partial upload, with and without a version id;
- smoke mismatch;
- missing stamp;
- served ≠ built (a version without markers);
- the rollback record.

All fixtures use stubs and temporary directories; none touches production.

## 3. Owner steps: administrative settings and cutover order

None of these steps can be done from a pull request. Do them in this order;
each one is safe on its own.

0. **Confirm the publisher (read-only).** In Cloudflare, open Workers & Pages
   → `defiscoring` → Deployments and note the active version. Is it
   `58fc0123-…` or later, and does its source say "Workers Builds"? Then check
   Settings → Builds for the connected repository and branch. Optionally, from
   a checkout, run `npx wrangler deployments status` with a read-capable
   token.
1. **Fix `main`:** merge #328 (the coverage-inventory entry for
   `worker/handlers/auth-google.js`). Every deploy run since #72 stops on that
   one assertion.
2. **Require the checks on `main`** (#549, #572). In Settings → Rules →
   Rulesets for `main`, require a pull request and the single status check
   **"CI verdict"** with source GitHub Actions. It is the job `verdict` in
   `.github/workflows/ci.yml`: it runs on every pull request and on
   `merge_group`, never reports `skipped`, and fails when any prerequisite in
   `.github/ci-verdict.json` failed, was cancelled, was skipped without a rule
   allowing it, or is missing. Do not require the individual job names: on a
   pull request they read "Tests / Worker integration suite" and so on, and
   they change when a job moves. Leave "Require branches to be up to
   date before merging" and the merge queue **off**: that is the owner's
   decision of 23 December 2026. It replaces the choice of 16 December.

   What that accepts: a pull request can merge on a green run from an older
   base, so two that are each green can turn `main` red together. It happened
   on 23 December. Before merging a batch, merge the branches locally and run
   `npm test` on the result.

   State on 23 December 2026: the ruleset is active with a pull request,
   `CI verdict` from GitHub Actions, no deletion, no force push and an empty
   bypass list. `compare` below reports no difference from the policy.

   The policy is data in `docs/branch-policy.json`; a value that is `null`
   there (required approvals) is a decision the owner has not made. Rehearse first on an isolated branch with one clean
   pull request and one with a deliberately failing test. To check the
   result, save three read-only responses and compare them offline:

   ```bash
   gh api repos/DeFiScoring/website/branches/main            > branch.json
   gh api repos/DeFiScoring/website/rules/branches/main      > rules.json
   gh api repos/DeFiScoring/website/branches/main/protection > protection.json  # may answer 403
   node scripts/branch-policy.mjs compare --branch branch.json --rules rules.json --protection protection.json
   node scripts/branch-policy.mjs shape   # the required name is an always() job on pull_request and merge_group
   ```

   On 15 December 2026 this reports `main-unprotected`,
   `pull-request-not-required`, `required-check-missing:CI verdict`,
   `force-push-allowed` and `deletion-allowed`, and the protection endpoint
   as unknown (403 for a read-only integration token). An unreadable
   endpoint is never reported as matching.
3. **Create the `production` environment** (Settings → Environments → New):
   - Deployment branches and tags: **Selected branches**, rule `main` only.
   - Optional: required reviewers, if the owner wants a manual gate before
     each upload. Note that this holds the single production lane while it
     waits.
   - Add environment secret `CLOUDFLARE_API_TOKEN`: a new token with **Edit
     Cloudflare Workers** on the defiscoring account only.
4. **Merge #284** (separate upload and verify jobs), **#285** (site-release
   re-poll), then **this PR**. Until this PR is merged, the upload job has no
   `environment:` and still reads the repository secret.
5. **Remove the repository-level `CLOUDFLARE_API_TOKEN`** (Settings → Secrets
   and variables → Actions → Repository secrets), and revoke the old token in
   Cloudflare. From then on, only a job running in `production` on `main` can
   read the token.
6. **Turn Workers Builds off as a publisher (#548): record, remove, then
   check at 0, 5 and 30 minutes.** Do this after step 4, so that production is
   never left with no publisher. Card A1 in
   `docs/release-evidence-record-2026-12-14.md` has the paste-ready form.
   1. **Record first (read-only).** Workers & Pages → `defiscoring` →
      Settings → Builds: connected repository, production branch, build
      command, deploy command, whether non-production branch builds are on and
      their command, and the build variable **names** (no values). Deployments:
      the active version id and its percentage. Paste these on #548 before
      changing anything; they are what "undo" restores.
   2. **Note the rollback reference:** the latest `published-verified` entry
      in the ledger (attestation summary or `release-record` artifact).
   3. **Remove the production deployment**, one of:
      - Settings → Builds → **Disconnect** (this also ends branch previews); or
      - keep the connection and set the production deploy command to
        `npx wrangler versions upload` (builds a version without activating
        it), **and** turn off non-production branch builds, or record why they
        stay on (they are versions of the production Worker with production
        bindings, #80).
      Record which on #548 (its acceptance item on previews).
   4. **Release through Actions:** merge the next change to `main`, or
      Actions → "Deploy to Cloudflare" → Run workflow on `main`. The end state
      must be `published-verified`.
   5. **Check three times**, with Actions → "Deploy to Cloudflare" → Run
      workflow → `verify_only` (and `commit` = the release commit): right after
      the run ends (0 min), at **5 min** and at **30 min**. Each must pass
      `worker-release` and `site-release` with the full commit. Then confirm in
      Deployments that one version serves 100 % and its message starts with
      `deploy.yml <sha>`. Paste the three run links and times on #548.
   6. **Repeat step 5 after the following push to `main`.** A version you do
      not recognise is a finding even when its commit matches.
   7. **Observe:** no "Workers Builds: defiscoring" check without a preview
      URL on the next 5 `main` commits, and 24 h of scheduled attestation
      `match` with publisher `github-actions`. Both windows start at step 4;
      neither has started (2026-12-14).

   To undo: reconnect the repository, or restore the recorded deploy command.
7. **First deploy:** push (or merge) to `main`, then watch the `Deploy to
   Cloudflare` run. The end state must be `published-verified`, with both
   markers showing the merge commit.

## 4. Concurrency, superseded commits, stale re-runs

- Every run that can publish shares one group, `deploy-production`, with
  `cancel-in-progress: false`. A started run is never cancelled.
- GitHub keeps at most one pending run per group. A newer push replaces an
  older pending run, which shows as cancelled. **This is intended:** `main` is
  linear and the newer commit contains the older one, so intermediate commits
  are deliberately not published on their own.
- Just before uploading, `upload` compares its commit with main's current
  head. If they differ, the upload is skipped and the end state is
  `superseded`. This covers re-runs of old runs and pushes that landed while
  the run waited, and it fails closed if the head cannot be read. A re-run
  therefore never moves production backwards.
- `verify_only` dispatches and dispatches from other refs use their own groups,
  so they never replace a pending production run.

## 5. Failure reporting and the read-only state check

| End state | Meaning | What to do |
|---|---|---|
| `not-published` | test, build, preflight or asset verification failed: wrangler never ran with the token, and **publication never started** | fix and push; nothing to roll back |
| `outcome-uncertain` | `wrangler deploy` ran and failed (or was cancelled) **without** a version id, or the upload job ran and left **no upload receipt**; Cloudflare may have accepted it | check the state below before acting |
| `superseded` | not main's head; upload skipped on purpose | nothing; the newer run publishes |
| `published-unverified` | a version id came back (or the upload succeeded) and verification failed, did not run, or does not count for this upload | re-run `verify`, or roll back |
| `published-verified` / `verify-rerun-passed` | both markers name the commit, by a smoke record about this upload | — |

A published or verified state needs the receipt behind it (#553). The upload
receipt (`upload-<attempt>.json`) names the run, the attempt, the candidate
artifact's id and digest, and the Worker version id. A smoke record
(`verify-<attempt>.json`) verifies an upload only when it names the same
commit, was checked no earlier than the upload finished, and comes from an
attempt no older than the upload's; otherwise the record says why under
`verify.not_counted`. A later attempt that uploads nothing (a full re-run of
a run that is no longer main's head, or one that stops before wrangler) keeps
the run's earlier upload and its end state: it does not turn the run into
`superseded` or `published-unverified`.

The missing-receipt rule also holds from the second attempt on. The verify
job starts only after a green upload job, so a smoke record on file means the
upload job had succeeded by that attempt. If its result is now `failure` or
`cancelled` and no receipt is newer than the smoke record, the job ran again
and left no receipt: the run is `outcome-uncertain`, and the earlier receipt
is kept only as `upload.earlier_receipt`. A later receipt that shows the
deploy step did not run keeps the earlier upload and its verification.

Limit: job results carry no attempt number. With no smoke record on file, a
failed upload job that ran again without a receipt cannot be told from one
whose result is carried over from the attempt that wrote the receipt; the
record keeps that receipt, unverified, and its summary says the later attempt
may have run. The same holds when a receipt newer than the smoke record shows
the deploy step did not run and the run has a still later attempt with no
receipt: the earlier upload and its verification are kept, with that note in
the summary. A green upload job always uploads its receipt, so a green
result with only an older receipt is read as "not run again". Telling these
apart needs the attempt in which the upload job last ran (the Actions jobs
API lists a `run_attempt` per job); the record job does not read it today.

The **release ledger** (`scripts/release-ledger.mjs`, built hourly by
`attest.yml`) orders releases by when their upload finished, never by when a
record was written: re-running a run's `release-record` job writes a new
`generated_at` for the same upload and must not move it. An entry with no
upload receipt has no publication time; it is placed by run id and is never a
rollback target. Each entry carries commit, Worker version id, run id and
attempt, and artifact digest, and says whether it can be a rollback target
(`rollback_eligible`) or why not (`rollback_excluded`). The ledger's rollback
target is the last entry that is verified as above, names both a version
id and an artifact digest, and whose latest check did not fail. A receipt
written before #553 names no artifact digest; the record's candidate digest
stands in only when the record was written by the attempt that uploaded,
because a later attempt may have rebuilt the candidate (otherwise
`rollback_excluded` is "artifact digest not bound to the uploading attempt"). A `verify_only` record marks the latest upload of
its commit that had finished when it checked, and never reorders entries. An
upload with no receipt has no finish time; it had finished when its record
was written, so a passing `verify_only` check made after that settles the
entry (`verify-rerun-passed`). Such an entry still names no version id, so it
is not a rollback target. Re-running that run's record job writes a later
time, and a check older than it no longer counts.

Each entry also carries the latest check of its upload as `last_verify`
(#584): the run's own smoke check, or a later `verify_only` check bound to it
by the same rule, passed or failed. A `verify_only` run that left no smoke
record at all (timed out, cancelled, crashed) checked nothing, which is not a
pass: it is carried as `last_verify { ok: false, no_result: true }` at the
time its record was written. A failed `verify_only` check verifies nothing:
the entry keeps its end state and its verified-at. It is carried so that the
hourly evidence report (`docs/release-evidence.md`) does not call the serving
release `verified` after its latest check failed: a failed assertion is
`attention`, a host that gave no answer is `unknown`, and a later passing
check clears both. Whether such an entry may still be a rollback target is an
open owner decision (#584); until it is made the safe answer applies: an
entry whose latest check failed, got no answer or left no result is not a
rollback target (`rollback_excluded: "latest check failed (…)"`), and a later
passing check makes it one again.

`consecutiveUnverified` (the hand-off to #84) counts back from the newest
result to the last verified one. A failed `verify_only` check of the live
release counts as one more unverified result, one that left no smoke record
counts too, and a passing one resets the count: the count never hides a
failed or missing check. Whether #84 should count only unverified
publications is the owner's call.

**Separate Worker and Pages identities (#81).** Worker records (deploy.yml)
and Pages production records (pages.yml, `component: "pages"`) are separate
ledgers: the top-level `entries`, `current` and `rollback_target` are the
Worker's, and `pages` holds the Pages ones. A Pages entry names the Pages
deployment id, the immutable deployment URL and the tree digest; its smoke
record counts only when it names the same revision and the same deployment
id, was checked no earlier than the upload finished, and comes from an
attempt no older than the upload's. `release-record.mjs pages-upload`,
`pages-verify` and `pages-finalize` write the Pages receipt, smoke record
and record (artifacts `pages-release-upload-<n>`, `pages-release-verify-<n>`
and `pages-release-record`).

Each verified entry also names the host its verifying check was made against
(`verified_base`, #585): the run's own smoke check, or the latest passing
`verify_only` check. The evidence report compares it with the attested host.
The ledger's answer to "who published what production serves" is the newest
entry for the served commit, with that entry's version id and publication
time. It is a reading of the commit: production reports no version id, so two
versions of one commit are not told apart (the open decision in #585).

The record (artifact `release-record`) holds the Cloudflare **version id**
from `WRANGLER_OUTPUT_FILE_PATH`, the wrangler and Node versions, what the
upload verified before deploying (`site_sha256`, `bundle_sha256`, the
compatibility date and, once #571 lands, the validation evidence id), and
the rollback target. The workflow names that target with
`node scripts/release-ledger.mjs rollback-target --dir <records> --exclude-run <this run>`,
which prints the ledger's rollback target as JSON; until deploy.yml uses it,
the target is the last run whose `upload` **and** `verify` jobs both
succeeded. Either way the rollback plan names a version only when the
evidence passed in agrees with the ledger's rule: the same commit, verified,
with a Worker version id and an artifact digest, and a latest check that did
not fail. Otherwise `target_version_id` is null and `target_excluded` says
why. Each version is also uploaded with the message
`deploy.yml <sha> run <id>/<attempt>`, so the Cloudflare deployment list
names the commit.

**Read-only state check:**
- the dashboard: Workers & Pages → `defiscoring` → Deployments;
- `npx wrangler deployments status`;
- or Actions → Deploy to Cloudflare → Run workflow with `verify_only`, which
  checks both markers without uploading.

## 6. Rollback (owner-controlled, separate from deploys)

Never roll back by re-running an old deploy run: the stale-run guard skips the
upload. To return production to a known-good version:

1. Pick the target from the run's **rollback record** (`rollback` in
   `release-record.json`, also shown in the summary). It holds:
   - `target_commit`: the ledger's rollback target (see above);
   - `target_version_id`, `target_artifact_digest`, `target_run_id` and
     `target_run_attempt`: from the evidence for that target. When the
     evidence is missing, names another commit, or does not show a verified
     upload with a version id and an artifact digest, the version id is null
     and `target_excluded` says why;
   - and the steps below.

   The workflow never executes a rollback.
2. Cloudflare dashboard → Deployments → the version → **Rollback**, or
   `npx wrangler rollback <version-id> --message "rollback to <sha>"` with the
   owner's token.
3. Run `verify_only` with `commit` = the target sha. Both markers must name
   it. `release.json` comes with the version's own assets, so a rollback
   restores both markers together.
4. Then fix forward on `main`. The next push publishes normally.

**D1 compatibility:** a rollback changes the Worker and its assets, **not**
the D1 schema. Migrations must therefore be backward compatible with the
previous release (expand first, contract later). Use only additive tables and
columns, and drop nothing that the previous Worker reads. A release that
cannot meet this needs an owner-planned, written rollback and must not rely
on a one-click rollback. `test/worker-schema-compat.mjs` checks this with
the real code: the previous schema commit's Worker (`git archive`) on the
upgraded, populated schema answers every listed route exactly as on its own
schema, and this Worker answers them on the pre-upgrade schema as on the
upgraded one (or the route is listed in `NEEDS_MIGRATION`).

## 7. D1 readiness gate for releases with new migrations

`/health` is **liveness only**. It reports bindings and `release`, and it
never touches D1's schema, so a green canary does not prove the migrations
are applied. The release record lists migration files changed since the last
verified release (`Migrations since last verified`). When that list is
non-empty, the owner applies and checks the migrations **before** the deploy
that needs them (or before merging it to `main`):

1. `npm run migrate:remote` (= `wrangler d1 migrations apply defi_health
   --remote`). Use `--remote`: `migrate:local` writes to a local copy, and its
   output looks identical.
2. Read-only readiness check: `npx wrangler d1 migrations list defi_health
   --remote` must report no pending migrations. Then run the schema queries
   in `docs/smoke-checklist.md` § B (`d1_migrations`, `sqlite_master`,
   `pragma_table_info`) for the new tables and columns. The ledger alone is
   not proof (see § B).
3. Record the result as the repository **variable**
   `D1_SCHEMA_READY_THROUGH`: the migration **slots** confirmed applied, as
   a list of slots, ranges or file names. For `main` at `f879b98` that is
   `0001-0017,0023,0028,0038`. A high-water mark such as `0038` is not
   enough: slots 0018–0022, 0024–0027 and 0029–0037 belong to open stacks
   (#200), so a later `0018_registry.sql` sorts below `0038` and would pass
   unapplied. The gate therefore refuses any range, or bare single value
   (read as `0001`–N), that spans a slot with no file or with two files.
   When two files share a slot, attest each by its file name. A slot listed
   twice (repeated, or inside two overlapping ranges) is refused, and the
   refusal names both entries. The variable is not a secret. Setting it is
   the owner's decision. Once it is set, the gate enforces it; while it is
   empty, the gate only reports, with the number of unchecked files.

   `scripts/schema-readiness.mjs` (#391) is the source of truth: it alone
   decides ready, pending or drift. To transcribe the same read-only dump it
   reads into the variable's value:

   ```bash
   node scripts/release-schema-gate.mjs --suggest d1-dump.json
   ```

   This prints `attestation`, plus the candidate files the dump does not
   record (`pending`). It refuses to suggest anything when the dump records a
   name this tree lacks, because that is #391's `drift`.
4. Only then let the deploy proceed (merge to `main`, or approve the
   `production` environment if reviewers are configured).

**Enforced before the production lane.** `deploy.yml`'s `candidate` job holds
no token and runs no environment. It runs `scripts/release-schema-gate.mjs`
against the candidate's `migrations/` directory and the evidence manifest below. The slot list had these results:

| Condition (slot list, transitional) | Gate result | End state |
|---|---|---|
| Every candidate file is in a listed slot, range or file name, and every range is dense | `ready` | — |
| A candidate file is not listed, a listed slot or name matches no file (renamed or renumbered), or the list is ambiguous or malformed | `refused`: the job fails, `upload` never starts | `not-published` |
| No attestation | `unattested`: a warning, not enforced | — |

`deploy.yml` used this list until #550. It now uses the evidence manifest below; the list stays available on the command line.

The slot list cannot see an applied file whose bytes were edited, nor a file
renamed inside its own slot, nor which database it describes, nor when.

### Evidence manifest (#550)

The manifest replaces the slot list. It is written from the same read-only
dump #391 reads (the three `SELECT`s in `DUMP_SQL`: ledger, columns, and
indexes and triggers), reviewed, and then
evaluated against the candidate tree:

```bash
node scripts/schema-readiness.mjs --dump d1-dump.json --emit-manifest d1-evidence.json --database-id <HEALTH_DB id> --taken-at <time the dump was taken>
```

```bash
node scripts/release-schema-gate.mjs --manifest d1-evidence.json --max-age-hours <owner's maximum> --json schema.json --summary
```

Run the first command from the commit that was migrated: the manifest
records the sha256 of each applied file as it is in that checkout. It also
records the database id, the capture time, the `d1_migrations` names in
order, the column rows and their fingerprint, and the index and trigger rows
(`objects`, with uniqueness and key columns) and theirs. The gate recomputes
readiness from the manifest against the candidate, so a manifest claiming
`ready` is not believed. It reads the database id from the candidate's
`wrangler.jsonc` (`HEALTH_DB`).

| Condition | State | Exit |
|---|---|---|
| No manifest | `missing` | 1 |
| Not JSON, wrong schema, a recorded name without a sha256, columns that no longer hash to `columns_sha256`, or `objects` missing (a two-query dump) or no longer hashing to `objects_sha256` | `malformed` | 1 |
| No maximum age given (`--max-age-hours` or `D1_EVIDENCE_MAX_AGE_HOURS`) | `unconfigured` | 1 |
| `database_id` is not `wrangler.jsonc`'s `HEALTH_DB` id | `wrong-database` | 1 |
| Taken longer ago than the maximum age, or in the future | `stale` | 1 |
| At the upload re-check, the manifest's sha256 is not the one the candidate job evaluated (`--expect-sha256`) | `evidence-changed` | 1 |
| `--artifact-manifest release-manifest.json` names another commit than `--candidate-commit`, or no commit is given | `other-candidate` | 1 |
| A recorded name the candidate lacks, including a rename that keeps the slot number | `renamed` | 1 |
| A candidate file whose bytes differ from the recorded sha256 | `changed` | 1 |
| #391 readiness, recomputed, is `drift` (a table, column, index or trigger missing, different or unexplained) | `drift` | 1 |
| A candidate migration the manifest does not record | `pending` | 1 |
| None of the above | `ready` | 0 |

Every result also names the **expected schema revision** of the candidate
(`expected_revision`: its newest migration file, the file count and a sha256
over each file's name and bytes) and the candidate commit it was evaluated
for. `scripts/release-record.mjs finalize --schema-evidence schema.json`
writes the manifest's sha256, capture time and database id, the expected
revision and that commit into the release record beside the state, and
flags evidence judged for another commit than the record's
(`commit_matches: false`). Each state has a fixture in
`test/worker-release-contract.mjs`.

**Enforced in `deploy.yml` (#550).** `candidate` evaluates
`release/d1-evidence.json` with `--require`. `upload` evaluates it again after
environment approval and after the artifact is verified, with
`--expect-sha256` and `--artifact-manifest`. Without a manifest, or with one
that is not `ready`, nothing is uploaded and the release record ends
`not-published`. `D1_SCHEMA_READY_THROUGH` is no longer read.

Owner decisions:
1. **Evidence source (2026-12-16):** a manifest committed through a reviewed
   pull request. CI holds no database credential.
2. **Maximum age (2026-12-24):** 7 days, replacing the 24 hours of 16
   December. The variable `D1_EVIDENCE_MAX_AGE_HOURS` overrides it. A deploy
   after that is refused as `stale` until a pull request brings a new capture.
   The age does not matter for migrations: a release with a migration the
   manifest does not record is refused at any age. What the limit bounds is how
   long a change made to the database by hand can go unnoticed.

The candidate job also re-checks that the commit is still `main`'s head, so a
superseded run never enters `production`. Live run 48618902464 showed why
this matters: when the stale check ran only inside the environment job, it
left a GitHub deployment "production: success → https://defiscoring.com" for
`9649ae0`, a commit that was never uploaded. A GitHub deployment record is
therefore not publish evidence either; the markers in §2 are.

The readiness check itself, against a D1 dump, is
`scripts/schema-readiness.mjs` from #391 (Session 03, #82). This gate only
consumes its result. The pipeline never holds a database credential.

A dedicated `/health` schema-readiness field would make this checkable by the
canary. That is a Worker change (`worker/index.js` is owned by the router
lane) and is out of scope here.

### When `migrate:remote` failed, was cancelled or timed out (#595)

Wrangler sends each migration file and its `d1_migrations` INSERT as one
command, so a file that fails leaves nothing behind and no ledger row. On
local D1 this is tested by `test/migration-ledger.mjs`. Whether the same
holds for a remote apply that is cut off mid-request has **not** been
rehearsed. That needs the owner, an isolated non-production D1 database and
their credential, and the result belongs in this section. Until then, treat
an apply whose outcome you did not see as unknown, and do not just run it
again:

1. Take the read-only dump: the three `DUMP_SQL` queries in
   `scripts/schema-readiness.mjs`. Use `--remote` and the read-only console
   or `wrangler d1 execute --json`. This writes nothing.
2. Run `node scripts/schema-readiness.mjs --dump d1-dump.json`.
3. **`pending`**: the schema matches the ledger. For each pending file,
   confirm that none of its tables or columns exists. Then, and only then,
   rerun `npm run migrate:remote`.
4. **`drift`**: some objects exist that no recorded migration explains. This
   is a file that committed without its ledger row, or something applied by
   hand. **Do not rerun.** Follow `docs/smoke-checklist.md` § B: compare the
   objects with the file and record the ledger row by hand only when they
   match it exactly. A rerun is refused by six files on `main` (0008, 0009,
   0010, 0015, 0028, 0038: duplicate column or index). It is silently
   replayed by the rest. Two files are not safe to execute twice:
   - `0017_provider_registry.sql`: on a registry that has gained a chain
     since it first ran, it adds 3 endpoints, 7 capabilities and 3 version
     rows dated before the chain existed.
   - `0011_alert_deliveries_audit.sql`: it rebuilds `alert_deliveries` in its
     own shape, so once 0040 has run it silently drops the eight columns 0040
     added, and their values.

   The per-file outcomes are pinned in `test/migration-ledger.mjs`
   (`REFUSED`, `NOT_REPLAY_SAFE`). Owner decision of 2026-12-16 (#595, A + C):
   0017 stays unchanged and listed. From migration 0043 on, a seed statement
   that selects from a table must name that table's keys literally, so a
   second execution cannot write rows for keys added later.
   `test/migration-seed-keys.mjs` enforces this. An intended exception needs
   `-- seed-keys: exempt #<issue> <reason>` on the line before the statement.
5. **`ready`**: nothing to do. Record the attestation as in step 3 above.

Never apply a migration file with `wrangler d1 execute --file`. It writes no
ledger row, so the next `migrate:remote` runs the file a second time.

### What CI proves and what is still an approval

| Check | Where | Holds a credential? | Approves a deploy? |
|---|---|---|---|
| Tests, site build, dry-run, browser checks (install retried at most 3 times; the browser check never retried) | `test`, `browser`, `build` jobs | no | no: a failure stops the run |
| Head of `main` and D1 schema attestation (evidence manifest once switched on, #550) | `candidate` job | no (`GITHUB_TOKEN` read only) | no: it only refuses |
| Artifact by id with `digest-mismatch: error`, manifest commit = `GITHUB_SHA`, site and bundle digests = build outputs | `upload` job, before `wrangler deploy` | Cloudflare token present but not yet used | no: it only refuses |
| `/health` and `/release.json` name the commit; www → apex | `verify` job | no | no: it records published-unverified |
| Merge to `main` | GitHub | owner | **yes** |
| Required reviewers on the `production` environment (if configured) | GitHub environment | owner | **yes** |
| The evidence manifest `release/d1-evidence.json` and its maximum age (#550) | reviewed PR / repository variable `D1_EVIDENCE_MAX_AGE_HOURS` | owner | **yes**, for releases with new migrations |
| `npm run migrate:remote`, rollback, Workers Builds and Pages settings | owner's machine or dashboard | owner | **yes** |

A green check only ever means "not refused". Every row marked **yes** is an
owner action, and this pipeline never performs it.

`test/toolchain.mjs` (a `deploy.yml` test step) pins the D1 half of that: no
workflow step, no package script other than `migrate:remote`, and no script
under `scripts/` or `test/` runs `d1 migrations apply` or `d1 execute`
without `--local`, uses `--remote` with D1, runs `migrate:remote`, or calls a
D1 HTTP write endpoint; `deploy.yml` contains no migration command at all; and
`package.json` has no `pre`/`post` lifecycle hook that could chain one. A
deploy therefore cannot apply a migration or a repair as a side effect (#82).

## 8. Hand-off to Cloudflare Pages (#86 and #467, Session 03)

#86 moves the static site to Cloudflare Pages. Session 03's repair of its
workflow is #467, which targets #86's branch. #86 leaves the Worker for
everything dynamic. When the owner cuts over, the two markers come from
**two** publishers: `/health` `release` from this Worker, and `/release.json`
from the Pages deployment. The contract above still has to hold, so:

- Pages stamps `release.json` with the same 40-character commit that the
  Worker reports. #86's build already sets `RELEASE_SHA` from
  `github.event.pull_request.head.sha || github.sha`.
- The two production uploads must not race. #86 uses its own
  `pages-production` concurrency group, and this workflow uses
  `deploy-production`. Two options for the owner:
  - **(a)** one lane: both groups become `deploy-production`, or Pages
    production becomes a job of this workflow after `upload`;
  - **(b)** Pages production first checks that `/health` `release` equals
    its commit. If it does not, it holds and reports, rather than promoting a
    split release.
- `scripts/smoke.mjs` then runs once, after both uploads, and requires both
  markers to equal `C`. `www-redirect` asserts the same thing as before (one
  301 from `www` to the same path and query on the apex), but who answers it
  changes. Once `www` is a Pages custom domain the redirect is the Pages
  router's, for every path; the Worker's own redirect is reached only if its
  `www.defiscoring.com/*` route is kept. Both use the same helper
  (`canonicalRedirect` in `worker/lib/edge-headers.js`), and which of the two
  serves `www` is an owner decision recorded in `docs/pages-migration.md`
  (*Canonical host*, #570).
- Until cutover, `deploy.yml` remains the publisher of both markers.

## 9. Dashboard changes for owner approval

None of these are made by any PR. They are listed so the owner can approve
them one by one; the order is in §3.

| Where | Change | Why |
|---|---|---|
| Cloudflare → Workers & Pages → defiscoring → Settings → Builds | First record the settings on #548 (§3 step 6.1). Then **either** Disconnect the Git repository, **or** set the production deploy command to `npx wrangler versions upload` (uploads a version without activating it) **and** decide branch previews: turn off non-production branch builds, or record why they stay | Ends the second publisher (§1, `workers-builds` in `docs/publishers.json`). `versions upload` keeps build feedback on commits without ever changing what production serves; previews run with production bindings either way, hence the separate decision |
| Cloudflare → My Profile → API Tokens | Issue a new token (Edit Workers, defiscoring account only); revoke the old one after cutover | The environment-scoped secret replaces the repository-wide one |
| GitHub → Settings → Environments → `production` | Deployment branches: `main` only; optional required reviewers; secret `CLOUDFLARE_API_TOKEN` | The environment's branch policy backs the in-workflow ref guard |
| GitHub → Settings → Secrets and variables → Actions | Delete the repository-level `CLOUDFLARE_API_TOKEN` | Only `production` jobs on `main` can read the token |
| GitHub → Settings → Rules (main) | Nothing to change. Keep `CI verdict` required and "Require branches to be up to date" off (#549) | Matches the owner's decision of 23 December |
| GitHub → Settings → Pages | Record on #583 whether GitHub Pages is unused or a fallback. If unused: confirm DNS has no `github.io` record for apex and `www` and Pages has no custom domain, then set the source to None | It deploys every `main` push to `github-pages` (§1 update). Gate and closure windows: the `github-pages-legacy` row of `docs/publishers.json` |
| GitHub → Settings → Secrets and variables → Actions → Variables | Set `D1_SCHEMA_READY_THROUGH` (applied slot list, e.g. `0001-0017,0023,0028,0038`) after each confirmed `migrate:remote`. For `main` at `df2de95d`, after a full migration: `0001-0028,0032,0034,0036-0039` (20 files pending on the 12-13 record) | Enforces the D1 readiness gate (§7) |
| (After the #86 cutover) Pages project settings | Production branch `main`; no Git-integration builds alongside `pages.yml` | One Pages publisher (#81) |
