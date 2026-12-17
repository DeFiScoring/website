# Sprint 10 — S02 handoff: CD, Cloudflare Pages and release integrity (2026-12-15)

Issues: #77, #78, #79, #80, #81, #107, #126, #132, #133, #134, #547, #548,
#552, #554, #555, #563, #569, #570, #573, #582, #583, #584, #585, #586.
Assigned PR: [DeFiScoring/website#681](https://github.com/DeFiScoring/website/pull/681).
Shared-file changes: S03 under #200.

This session made **no** production deployment, rollback, DNS change,
publisher disconnection, environment, approval or credential change. Live facts
below are read-only GitHub API reads made on 2026-12-15. The production hosts
cannot be reached from this session, and no signed-in Cloudflare or GitHub
settings page was opened (see "Browser task").
**No production cutover is complete.** Every observation window below is OUTSTANDING.

## Where the work is

| What | Where |
|---|---|
| PR | [#681](https://github.com/DeFiScoring/website/pull/681), branch `codex/ci-audit-followup-573-570-565-564-563-562` (owner's draft; updated here, not duplicated) |
| Previous S02 work | [#671](https://github.com/DeFiScoring/website/pull/671), merged 2026-12-15T12:24:53Z as `e3f4c7f8` |
| Candidate SHA (code under test) | `29462abc9498463a7fbb57df60ea80e5a00abd4f` (`main` `4f50091a` merged in; this file is the only later change) |
| S03 patch (workflows, `wrangler.jsonc`, `worker/index.js`) | `docs/handoffs/2026-12-15/S02-S03-integration.patch`, sha256 `d3d74041e16591d870fcd96deded951296a53afb9506f0a39bd233f4814bfd95`, made against `d15c96b6` and checked with `git apply --check` on the candidate. It replaces the 2026-12-14 copy, which no longer applied |
| Earlier record | `docs/handoffs/2026-12-14/S02.md` (cards A1–A6, OWNER-78/134, rehearsals) and `docs/release-evidence-record-2026-12-14.md` |

## Commits added to #681 by this session

| Commit | What |
|---|---|
| `1a513981` | Merge of `main` `4f50091a` (clean) |
| `7e685f7f` | `test/release-ledger.mjs`: the "attest.yml has no secret" check (the one failure in the PR's Attestation fixtures job, 122/123) now allows exactly one reference, `ATTEST_HEARTBEAT_URL`, and pins the heartbeat step to the schedule after the evidence files and upload succeeded; 124/124 |
| `10e7dd13` | `docs/release-guards.md`: the heartbeat secret beside the three publisher secrets |
| `d15c96b6` | S03 patch moved to 2026-12-15 and rebuilt; references in `CHANGELOG.md`, `docs/contract-index.json` and the 12-14 handoff updated; `test/manifest.json` classifies `attest-heartbeat`, `parity-timezones` and `script-paths` as attest.yml workflow steps |
| `29462abc` | Patch rebuilt on `d15c96b6` (manifest line for `worker-internal-paths`) |

### How the S03 patch now composes with #681 (`attest.yml`)

- Concurrency: the patch's per-run group (`workflow_run.id || ref`) with #681's
  `cancel-in-progress` only for pull requests.
- Report step: `--second-publisher` and #681's `--fail-on` list (the seven
  schedule and observation findings).
- Evidence check: #681's (both `attestation.json` and `evidence.json`); the
  patch's weaker one dropped.
- #681's heartbeat step kept; the patch's `settle` (+5/+30 min) and
  `schedule-watch` jobs follow it.
- `test/workflow-guards.mjs`: the `workflow_run` observer rule would refuse
  the whole file because it holds a secret. It now refuses a secret in any job
  that can run on `workflow_run`. A job counts as off that path only if its
  `if:` is a list of `github.event_name == '…'` equalities, none of them
  `workflow_run`. New probes: a schedule/dispatch-gated secret passes. These
  are refused: a gate that includes `workflow_run`, `always() && …`, no
  `if:`, and a workflow-level `env` secret. Result: 76/76, no known gaps.

## Verification

### Full suite on the candidate

`npm ci && npm test` on a clean worktree at `29462abc` (Node 22, net guard enforced), 2026-12-15:
**246/246 suites, 13,149/13,149 checks, exit 0**, in 4 min 28 s.

### Focused suites

On the candidate, and with the S03 patch applied (`c681` worktree):

| Suite | Candidate | With patch |
|---|---|---|
| release-ledger | 124/124 | 124/124 |
| workflow-guards | 59/59, 17 strict XFAIL (each closed by the patch) | 76/76, 0 known gaps |
| pages-workflow | — | 87/87 |
| pages-pipeline | 65/65 | 65/65 |
| worker-internal-paths | — (arrives with the patch) | 16/16 |
| attest / attest-heartbeat / script-paths / parity-timezones | 68/68, 8/8, 6/6, 3/3 | same |
| contract-index | 112/112 | — |
| test-manifest | 24/25 | 24/25 |

`test-manifest` fails one check on `main` `4f50091a` itself. Three test files
from other sessions are unclassified: `access-refusals-worker`,
`dependency-graph`, `non-evm-coverage`. This PR classifies its own three and
adds none.

Hosted CI on `29462abc` (2026-12-15, finished 15:34Z): every check that ran passed. That covers Attestation fixtures (it failed 122/123 on `e2744316`), Worker integration suite, Build site, Parity with Jekyll output, Site build/dry-run/browser checks, Source quality, CodeQL, Dependency review and Workers Builds. The four credentialed or production jobs were skipped, as on every PR. `mergeable_state`: clean.

## Live evidence read on 2026-12-15 (GitHub API, read-only)

| Fact | Value |
|---|---|
| `main` head | `4f50091a1e9ee788ebd1bc00d61e89b5b2323745` |
| Latest Actions deploy | run 49561999353 (`4f50091a`): upload 14:31:20Z, Worker version `9ae5bea4-8556-447c-95f9-ceb159887cd4`, verify success 14:31:43Z, release-record 14:32:04Z |
| Second publisher (#548) | check "Workers Builds: defiscoring" completed **success** on `4f50091a` at 14:26:25Z, and on PR heads (production-bound previews). **Workers Builds is still a live production publisher.** Last read: the Actions version was uploaded after it (14:31:20Z). What production serves now is UNKNOWN from here |
| GitHub deployments | for each `main` commit: `github-pages`, then `pages-production`, then `production` (e.g. `4f50091a`: 14:22, 14:27, 14:30). **GitHub Pages is still publishing (#583)** |
| Scheduled attestation (#573) | cron `23 * * * *` (hourly), but only 7 scheduled runs since 2026-12-11: 12-11 12:09 failure, 12-12 05:58 failure, 12-12 22:30 failure, 12-13 10:04 failure, 12-14 02:02 failure, 12-14 17:43 **success** (the only `match`), 12-15 14:12 failure. Gaps run from 12 to 31 hours. This is the silent gap that the external heartbeat in #681 is meant to catch |
| Run 49559975428 (12-15 14:12) | `production-behind`: production served `25581386`, 3 commits behind `main` `0a762300`, while that commit's deploy was in flight (its `production` deployment was recorded at 14:14). Also `served-version-identity-unverified` (owner decision #585 A/B/C not recorded) |
| Pages run 49559020343 (`0a762300`) | "Verify production" failed: every route on the new deployment URL answered 404 HTML. The next run (49561999476, `4f50091a`) succeeded. Cause not established (propagation is the likely one); recorded, not explained away |

## Task status (20)

| # | Task | Status | What remains (owner or session) |
|---|---|---|---|
| 1 | Reconcile #681, finish attestation safeguards, full suite | done in code: merged with `main`, CI failure fixed, patch composed, fresh full suite above | Owner review (PR is draft) |
| 2 | #548 single Worker publisher | code done (#671): `--second-publisher`, settle jobs in the patch. **Not met live**: Workers Builds built production at 14:26:25Z today | Owner card A1 (Cloudflare › Workers › `defiscoring` › Settings › Builds: disconnect or turn off production deploys); then W1–W4 |
| 3 | #126 serving revision, prerequisites, M0 | done (record 2026-12-14); today's served revision read only via the 14:12 attestation (`25581386`) and the 14:31 verify (`4f50091a`) | D1 schema read (A3); environment reads via the browser task |
| 4 | #77 / #552 smoke contracts | done (#671; #77 met by run 49277670545). #685 (owner, open) strengthens verify-pages further | Owner decision on the `--worker-sha` source; review #685 |
| 5 | #584 serving release judged | done (main, 425/425) | One live run after the patch |
| 6 | #585 artifact binding | done except Worker version identity | Owner decision #585 A/B/C (flagged on every live run as `served-version-identity-unverified`) |
| 7 | #586 second read and timestamps | done (main, 425/425) | none |
| 8 | #573 scheduled attestation and heartbeat | code done in #681 (scheduled runs not cancelled, findings fail, both files and upload required, heartbeat after upload only on schedule) and the patch's `schedule-watch` | Owner: provision the external monitor, store `ATTEST_HEARTBEAT_URL` (repository secret), run the missed-ping and recovery rehearsal in `docs/release-evidence.md`. The GitHub schedule gaps above show this is needed |
| 9 | #132 upload vs verify | done (#671) | Owner-dispatched `verify_only` re-run (creates no version) |
| 10 | #133 attestation, ledger, rollback target | done (#671); `rollback-target` wired by the patch | Patch; live rollback rehearsal (owner) |
| 11 | #78 main-only publication | guards done; patch adds "Tests result" and the pinned Ruby action | OWNER-78-1 (decided 2026-12-15: the single required check is `CI verdict`, #698; "Tests result" and "Pages result" stay workflow-internal aggregates), OWNER-78-2 (`production` environment: branch `main`) |
| 12 | #81 / #554 one artifact, evidence gates | done (#671); `--validation-evidence` slot empty | S01 #571 record; S04 dated exceptions expire 2027-01-12 |
| 13 | #134 Pages preview states | done (#671) | Token scope UNKNOWN; OWNER-134-1/2; rehearsals R134-a/b/c |
| 14 | #569 revalidation before preview | done in code; the workflow half is in the patch (`merged_onto`) | S03 applies; rehearsal R569 |
| 15 | #582 superseded candidates | done in code; the workflow half is in the patch (`--superseded`) | S03 applies; rehearsal R582 |
| 16 | #79 Node build | done: parity 0 differences (#681: 2,328 files); escaped-path build crash fixed in #681 | Ruby/Jekyll stays until W5/W6 pass |
| 17 | #555 publish allowlist | done (#671); reserved-path 404s in the patch | S03 applies (`worker/index.js`, `wrangler.jsonc`) |
| 18 | #563 parity acceptance | done (#601, #671, #681 timezone checks 3/3) | none |
| 19 | #80 / #570 routing | done offline (router 54/54, pipeline 65/65, smoke 112/112) | Isolated staging and rollback rehearsals (owner resources); `workers_dev` decision |
| 20 | #583 / #107 / #547 cutover, rollback, retirement, closeout | evidence plan and cards ready; **not started live**: GitHub Pages still deploys on every `main` push | Cards A1, A5; windows W1–W6; then close #107/#547 with that evidence |

## Observation windows (none started; no outcome recorded)

| Window | Starts when | Length | Status on 2026-12-15 |
|---|---|---|---|
| W1, W2 | first and second Actions-only releases after card A1 | checks at 0, 5 and 30 min | OUTSTANDING: A1 not done (Workers Builds active 14:26:25Z) |
| W3 | first merge after A1 | 5 consecutive commits | OUTSTANDING |
| W4 | first Actions release after A1 | 24 h of scheduled `match` | OUTSTANDING: only one scheduled `match` ever (12-14 17:43) |
| W5 | GitHub Pages source set to None | 14 days | OUTSTANDING: `github-pages` deployments continue (14:22 today) |
| W6 | card A5 | 7 days | OUTSTANDING |

## Blockers and credential scopes (names only)

| Blocker | Who | Scope or permission |
|---|---|---|
| Apply the S03 patch, add runner lines | S03 (#200) | repository write; workflow files |
| A1: Workers Builds production deploys off | owner | Cloudflare account access to the `defiscoring` Worker's Builds settings |
| #573 heartbeat | owner | external monitor account; repository Actions secret `ATTEST_HEARTBEAT_URL` |
| OWNER-78-1/2: required checks, `production` branch rule | owner | repository admin |
| #134 Pages token | owner | `CLOUDFLARE_PAGES_API_TOKEN` (Account › Cloudflare Pages › Edit) in `pages-preview` and `pages-production` only |
| Worker deploy token | owner | `CLOUDFLARE_API_TOKEN` in `production` only |
| A3: D1 schema gate | owner | Cloudflare D1 read/edit on `defi_health` |
| A5: GitHub Pages source None | owner | repository admin (Pages settings) |
| #585 version identity | owner | decision A/B/C (no credential) |
| `verify_only`, rehearsals | owner | `actions: write` (workflow dispatch) |

## Coordination

- **#685 (owner, open):** it edits `scripts/pages-smoke-matrix.mjs`,
  `scripts/verify-pages.mjs` and `test/pages-pipeline.mjs`. #681 also edits
  `pages-smoke-matrix.mjs` and `pages-pipeline.mjs` (escaped-path fixes).
  Whichever merges second needs a rebase. The S03 patch also edits
  `test/pages-pipeline.mjs` and must be re-checked then.
- **S03 (#200):** apply `docs/handoffs/2026-12-15/S02-S03-integration.patch`
  after #681 merges. It is made against #681's head and will not apply to
  `main` before that.
- **S01:** #571 validation record. **S04:** badge and legacy-status semantics.
  **S05:** browser evidence. **S15:** consumes this file.

## Browser task (read-only; for ChatGPT/Codex with signed-in browser access)

Paste this to an assistant with signed-in browser access. It only reads; it
changes nothing.

```text
You have signed-in browser access to GitHub (repository DeFiScoring/website)
and to the Cloudflare dashboard. READ ONLY: do not click Save, Disconnect,
Delete, Retry, Deploy, Rollback, Approve, Re-run or Create anywhere. Do not
reveal or copy any secret value, token, ping URL or account email; report
names, states and dates only. For each item, report what you saw and the date
and time (UTC) you saw it, or "not visible" with the reason.

Cloudflare (Workers & Pages):
1. Worker "defiscoring" > Settings > Builds: is a Git repository connected?
   If so, which repository and branch, whether production deployments are
   enabled, and whether non-production branch builds (previews) are enabled.
2. Worker "defiscoring" > Deployments: the three most recent deployments, each
   with its version id, time, source (Wrangler/API vs Workers Builds/Git) and
   the commit message or hash shown, and which one is "Active".
3. Worker "defiscoring" > Settings > Domains & Routes: the custom domains and
   routes, and whether workers.dev and preview URLs are enabled.
4. Pages project "defiscoring-web": production branch, whether Git integration
   is connected, the latest production deployment (id, time, commit), and the
   custom domains with their status.
5. Workers & Pages > D1 > "defi_health": the migrations list or table count,
   if shown (names only).

GitHub (Settings of DeFiScoring/website; requires admin view):
6. Settings > Pages: the build and deployment source, the branch, and the
   custom domain (if any).
7. Settings > Environments: for each of "production", "pages-preview" and
   "pages-production": deployment branch rule, required reviewers, wait timer,
   and the NAMES (not values) of environment secrets.
8. Settings > Secrets and variables > Actions: the repository secret NAMES
   only. Is ATTEST_HEARTBEAT_URL present?
9. Settings > Rules > Rulesets and Settings > Branches: for main, the required
   status checks by name, force-push and deletion protection.
10. Settings > Actions > General: workflow permissions (read vs read/write)
    and whether Actions may approve pull requests.

Return one table: item number, what you saw, UTC time seen.
```

Paste the result on #548 (items 1-3), #583 (items 4, 6), #78 (items 7, 9,
10), #573 (item 8) and #126 (item 5).

## Exact resume action

```bash
git fetch origin codex/ci-audit-followup-573-570-565-564-563-562
```
```bash
git checkout codex/ci-audit-followup-573-570-565-564-563-562
```
```bash
npm ci && npm test
```
```bash
git apply --check docs/handoffs/2026-12-15/S02-S03-integration.patch
```

Then, in order:
1. Owner: review #681, mark it ready and merge it.
2. S03: apply the patch and the requested runner lines.
3. Owner: cards A1 and A5, the heartbeat secret, OWNER-78/134.
4. Record W1–W6 with real dates on #548 and #583, then close #107 and #547.
