# Pages release: build once, verify, then promote (#81)

Internal runbook for #81, with the owner steps that remain for #81, #134 and
#78. It covers the static site on Cloudflare Pages
(`.github/workflows/pages.yml`, project `defiscoring-web`). The Worker
publisher is `docs/release-publisher.md`. The cutover of the apex is
`docs/pages-migration.md`.

> **Status (2026-12-15).** Prepared, not live. The rules are on this branch:
> `scripts/pages-promote.mjs`, the `rc-<sha12>` record rule in
> `scripts/pages-deploy-meta.mjs` and the `candidate-failed` end state in
> `scripts/pages-outcome.mjs`. The workflow change is
> `docs/handoffs/2026-12-15/S02R-pages-promote.patch`, for session 03
> (#200). Until S03 applies it, main still uploads straight to the production
> branch and verifies afterwards.

## 1. Why

On main `cabd152a`, a push to main runs `production`: it uploads the
artifact with `--branch main`, and `verify-production` checks it after the
upload. For the length of the verification, and for good if it fails,
`defiscoring-web.pages.dev` serves bytes nobody verified. #81 asks for the
reverse order: deploy the tested output, verify it, then promote the
identical bytes.

A PR preview cannot be the thing promoted. A PR builds GitHub's merge ref,
and the commit that lands on main is a different merge commit, so its
`release.json` (and with it the tree digest) differs. Main therefore builds
once and verifies its own release candidate.

## 2. The model

One build per push, one artifact (`dist`, digest `D`), two uploads of it:

| # | Job | Secret | What it does | Stops when |
|---|---|---|---|---|
| 1 | `build`, `parity` | none | build `dist/`, record `D` and the Actions artifact id | tests, build or parity fail |
| 2 | `current` | none (job token) | main's head is still this revision (#582) | head moved: `superseded`, nothing uploaded; unreadable: fails closed |
| 3 | `rc` | `pages-production` | re-check the downloaded tree is `D` and stamped with the revision; `pages-promote.mjs branch` names `rc-<first 12 hex>`; upload to that **preview** branch; output the record and `D` | tree or marker differ, branch is not this revision's `rc-…`, token missing, Wrangler fails |
| 4 | `verify-rc` | none | `pages-deploy-meta.mjs` checks the record (preview, `rc-<sha12>` of this revision, this commit, an immutable `https://<8 hex>.defiscoring-web.pages.dev` URL); `verify-pages.mjs --api unbound` on that immutable URL; then `pages-promote.mjs verified` hands over revision, branch, digest, deployment id and evidence `<branch>/<deployment id>` | any check fails: nothing is handed over |
| 5 | `production` | `pages-production` | runs only if `verify-rc` succeeded. Re-check the tree is `D`; `pages-promote.mjs check`: the verified candidate is this revision **and** digest `D`; the late current-main check; upload to the production branch with commit message `main <rev>, verified as <evidence>` | any check fails before the token step: nothing uploaded |
| 6 | `verify-production` | none | unchanged: immutable production URL, then the alias, in two separate steps (#552) | — |
| 7 | `pages-release-record`, `Pages result` | none | one record and one end state | — |

What the digest chain proves: the tree `production` uploads has digest `D`
(step 5 re-check), `D` is the build's digest, `D` is what `rc` uploaded
(step 3 re-check; `rc` outputs `D` only after Wrangler wrote a record), and
the candidate `verify-rc` passed carried `D` (step 5 `check`). The same
Actions artifact is downloaded in both jobs.

What it does not prove:

- The candidate is a **preview** deployment: it has no bindings, so it is
  verified `unbound`. Once the owner binds the API to production
  (`PAGES_API_BOUND=true`), the bound checks still run only after
  promotion, in `verify-production`. Promotion proves the static bytes and
  the router, not the API binding.
- Two Pages deployments of the same files are two deployment ids. Pages
  serves both from the same uploaded file hashes; the release marker
  `release.json` is checked on both.

End states (full table in `docs/release-guards.md` §1):

| State | When | Production changed? |
|---|---|---|
| `published-verified` | candidate verified, promoted, production verified | yes |
| `candidate-failed` (red) | `rc` failed, or `verify-rc` failed or was cancelled | **no** |
| `not-published` (red) | build/parity failed, head unreadable, or a pre-upload check in `production` failed (the promote check included) | no |
| `superseded` (green) | main moved before `rc`, or while `production` waited | no |
| `outcome-uncertain`, `published-unverified` (red) | as before | maybe / yes |

Records kept (90 days): `pages-candidate-verify-<attempt>` (the candidate's
smoke record: revision, rc deployment id, immutable URL, check outcomes),
`pages-release-upload-<attempt>` and `pages-release-verify-<attempt>`
(production), `pages-release-record`. The rc deployment id is also in the
production deployment's commit message in the Pages dashboard.

### Costs and side effects

- Two uploads per push. Direct Upload skips files whose hash the project
  already holds, so the second upload sends almost nothing.
- Every push to main leaves one preview deployment and one branch alias
  `rc-<sha12>.defiscoring-web.pages.dev`. They carry no bindings and
  `X-Robots-Tag: noindex` like every preview. The owner may delete old ones
  from the Pages dashboard; nothing depends on them after the run.
- `rc` and `production` both enter the `pages-production` environment, so
  GitHub records two `pages-production` deployments per push. As before,
  those records are not publish evidence (`docs/release-guards.md` §2).
  Required reviewers on `pages-production`, if the owner adds them, gate
  both jobs: two approvals per push. A separate environment for `rc`
  (for example `pages-candidate`, same token, main only) would avoid that;
  it is an owner choice and is not in the patch.

## 3. Applying it (S03, #200)

Order, on main `580e24bb` or later:

1. This branch (scripts and tests; they pass on main with or without the
   workflow change).
2. `docs/handoffs/2026-12-16/S02-S03-integration.rebased-580e24bb.patch`
   (sha256 `a606f264785f7a6917121a81556b18af01ca68abb4c199450778a631cbdc6641`).
3. `docs/handoffs/2026-12-15/S02R-pages-promote.patch` (sha256
   `71fdafe85197d9364bb0fc4c8c6ff567303ac7da8ec27cf29f6bdc064aad4a63`, rebuilt
   in place on 2026-12-16 after step 2). It edits `pages.yml`,
   `SECRETS.md`, `docs/publishers.json`, `docs/release-guards.md`,
   `test/pages-pipeline.mjs`, `test/pages-workflow.mjs`,
   `test/publishers.mjs` and `test/workflow-guards.mjs`.

```bash
git apply --check docs/handoffs/2026-12-16/S02-S03-integration.rebased-580e24bb.patch
git apply docs/handoffs/2026-12-16/S02-S03-integration.rebased-580e24bb.patch
git apply --check docs/handoffs/2026-12-15/S02R-pages-promote.patch
git apply docs/handoffs/2026-12-15/S02R-pages-promote.patch
```

### Rebuilt on main `580e24bb` (2026-12-16)

`docs/handoffs/2026-12-15/S02-S03-integration.rebased-cabd152a.patch`
(sha256 `9b15d0ae…b3dd5c6`) no longer applies to main `580e24bb`:
`git apply --check` rejects `test/manifest.json:294` (main reclassified
`workerd-flow-util`, the hunk's context line). The 2026-12-16 copy
re-applies the same hunks with `git apply --3way`; its only content
difference is that context line (the new `worker-internal-paths` deferred
entry now sits before `worker-release-contract`/`workerd-flow`). Every
other hunk is unchanged apart from index lines and offsets. The
`S02R-pages-promote.patch` rebuild changes only index lines and one
`SECRETS.md` hunk offset (main grew `SECRETS.md`).

### The cabd152a rebuild (2026-12-15)

The 2026-12-15 copy (`S02-S03-integration.patch`, sha256 `d3d74041…bfd95`)
no longer applies to main `cabd152a`: `git apply --check` rejects
`pages.yml`, `tests.yml` and `test/workflow-guards.mjs`. The rebuilt copy
`S02-S03-integration.rebased-cabd152a.patch` applies cleanly. It differs
from the 12-15 copy only in:

- `pages.yml`: the action version comments follow #697 (checkout
  `# v4.4.0`, upload-artifact `# v4.6.2`); the SHAs are unchanged.
- `tests.yml`: the `ruby/setup-ruby` pin hunk is dropped; #697 already pins
  the same SHA.
- `test/workflow-guards.mjs`: the removed block no longer holds the
  `pin:tests.yml:ruby/setup-ruby@v1` entry; the result is `KNOWN_GAPS = {}`.
- index lines and hunk offsets for `tests.yml`, `test/manifest.json` and
  `test/workflow-guards.mjs`.

On main + the rebuilt patch alone, `dependabot-config` (43/45) and
`security-quality` (38/39) fail: the patch gates the `attest` job with
`schedule || workflow_dispatch`, and the heartbeat exception in
`test/dependabot-config.mjs` knew only `!= 'pull_request'`. This branch
fixes the test (45/45 with and without the patch), so apply this branch
before the patch.

If #685 merges first, re-check `test/pages-pipeline.mjs` (both patches
touch it). No `test/run.mjs` line is needed for this change.
`workflow-guards` and `pages-outcome` stay in the deferred lane until S03
adds their runner lines (requested by S02 under #200).

## 4. Owner steps that remain

Nothing below can be done from the repository. Record evidence by name,
date and state only: never a token, token id or account id.

### #81

1. After S03 applies the patch, the first push to main is the rehearsal.
   From its run, record on #81: the run URL; the `rc` and `production`
   deployment ids; that both upload summaries show the same digest; that
   `verify-rc` passed on the immutable URL; that `verify-production` passed
   on the immutable URL and on the alias; the end state
   `published-verified`.
2. The failing path is not rehearsed live: on main it would need a broken
   release. The offline proof is `test/pages-pipeline.mjs` §8 and §8b (the
   real build through a stand-in Wrangler) and `test/workflow-guards.mjs`
   §8b (the workflow's steps executed). If the owner wants a live failure,
   the expected result is `candidate-failed` and no new production
   deployment in the Pages dashboard.
3. Cutover, rollback rehearsal, card A5 (GitHub Pages source None) and card
   A1 (Workers Builds production deploys off): unchanged, in
   `docs/pages-migration.md` and the 2026-12-14 S02 handoff.

### #134: the Pages token

1. **OWNER-134-1.** Keep `CLOUDFLARE_PAGES_API_TOKEN` as an environment
   secret in `pages-preview` and `pages-production` only, and delete any
   repository-level copy. Evidence: the environment secret **names**.
2. **R134-a, scope rehearsal.** With the Pages token, a Worker deploy must
   be refused. Run once from a local shell with the token in the
   environment, outside any checkout that holds production bindings:
   `npx wrangler deploy --dry-run=false` against a throw-away Worker name.
   Expected: an authentication or permission error. Record the error code
   and the date only. If it succeeds, the token is too broad: delete the
   throw-away Worker, revoke the token and issue one with *Cloudflare Pages ›
   Edit* only.
3. **OWNER-134-2.** Confirm the Pages project has no preview bindings. With
   this change that covers the `rc-*` candidates too: `verify-rc` fails if a
   candidate's dynamic routes answer.
4. **Rotation policy.** Decide a cadence and record it, with the date of
   the last rotation, in `SECRETS.md` §4a. The procedure there still holds,
   with one addition for this model: after replacing the secret in both
   environments, the next push to main uses it twice (`rc` and
   `production`). A failure at `rc` "Pre-upload — credential present" means
   the `pages-production` copy is missing; the run ends `candidate-failed`
   and production is unchanged. Revoke the old token only after that run is
   green.

### #78: the required check on `main` is `CI verdict` (owner decision)

Decided by the owner on 2026-12-15 (#78): the single required status check
on `main` is **`CI verdict`**, from `ci.yml` (#698). It is not an open
choice. Consequences for this change and the S02 patch:

- **"Tests result" and "Pages result"** (S02 patch) are **not** required
  checks. They stay as workflow-internal aggregates: each states one end
  state for its own workflow, and `test/workflow-guards.mjs` keeps checking
  that they need every other job. Nobody adds them to branch protection.
- **The Pages checks must feed `CI verdict`.** On #698's head,
  `.github/ci-verdict.json` lists `pages.yml` under `uncovered`, because Build
  site and Parity run in the same workflow as the credentialed jobs. The
  promote lane does not change that: `rc`, `verify-rc`, `production` and
  `verify-production` run on push to main only, after merge, so they are
  never part of a PR or merge-queue verdict. What the verdict needs is the
  credential-free part, and the S02R patch keeps it separable:
  `test/pages-workflow.mjs` asserts that `build` and `parity` hold no secret,
  name no environment and need nothing but each other.
- **Requirement for S03 / #698** (the wiring is in `ci.yml` and
  `.github/ci-verdict.json`, outside this branch):
  1. Move the `build` and `parity` jobs of `pages.yml` into a reusable
     workflow (`on: workflow_call`, outputs `revision`, `head_sha`,
     `merged_onto`, `digest`, `artifact_id`), and call it from `pages.yml`
     in their place, so the preview and promote jobs keep their
     `needs.build.outputs.*`. The file does not exist until that change
     adds it.
  2. In `ci.yml`, add a `pages` job that calls the same reusable workflow
     with no `secrets:`, and add `pages` to `verdict.needs`.
  3. In `.github/ci-verdict.json`, add a `pages` prerequisite
     (`workflow: pages-checks.yml`, `required_on: [pull_request,
     merge_group]`) and remove the `pages.yml` entry from `uncovered`.
  4. Re-target `test/workflow-guards.mjs` "aggregate" rules and
     `test/pages-workflow.mjs` job lookups to the split files in the same
     change.
  Making `pages.yml` itself callable is not recommended: it holds the
  `pages-preview` and `pages-production` secrets, a called run of a labelled
  PR would request the `pages-preview` environment and wait for its
  reviewers inside the verdict, and actionlint expects secrets of a
  reusable workflow to be declared under `workflow_call`.

**OWNER-78-1 (updated):** protect `main` (no force push, no deletion) and
require the single status check **`CI verdict`**; do not require "Tests
result" or "Pages result". Restrict the `production` and `pages-production`
environments to `main`. Record the settings page state (names and dates
only) on #78. Until S03 lands the `pages` prerequisite above, a Pages build
or parity failure does not block a merge; the owner may require it only
through `CI verdict` once it is wired. Branch protection is not readable
from this session (`protected: false` on 2026-12-15 by the public API; the
environments API was refused).
