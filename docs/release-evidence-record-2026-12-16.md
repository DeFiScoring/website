# Release evidence record, 2026-12-16 (release checks #50; #126, #548, #573, #583)

This record covers `main` at `d059a87bf48be1b4a6721735a055ccd7e552acc9`, the merge of #919. Everything here was read through the GitHub REST API (runs, jobs, check runs, annotations and artifact metadata). Nothing was dispatched, re-run, published or changed, and no production host was contacted from this session.

The publisher inventory is `docs/publishers.json`. This record supersedes the commit identity in `docs/release-evidence-record-2026-12-14.md`, which was at `df2de95d`. Its sections 3–8 (prerequisites, D1, cutover, retirement, observation windows) and its owner cards A1–A6 still apply. Section 4 below lists which of those cards are still open.

Artifact files could not be opened from this session, because their download host is outside its network allowlist. The digests in section 2 are the ones GitHub records for each artifact. The `artifact_digest`, `site_sha256` and `bundle_sha256` fields inside `release-upload-1.json` / `release-record.json` are not copied here: open the `release-record` artifact of the run to read them.

## 1. Commit and runs

| | |
|---|---|
| Commit | `d059a87bf48be1b4a6721735a055ccd7e552acc9` (main, merge of #919, 2026-12-16 10:07 UTC) |
| Tests | run 49771384248, push, attempt 1: **success** |
| Deploy to Cloudflare | run 49771384836, push, attempt 1: **success** (test → build → candidate → upload → verify → release-record) |
| Pages | run 49771384429, push, attempt 1: **success** (production upload and verify production; preview jobs skipped, as they are on push) |
| CodeQL | run 49771382723: **success** (actions, javascript-typescript, python, ruby) |
| Attest production release | run 49773093004, `workflow_run` after the deploy: settle check +5 min **success** (release evidence: production matches this commit; attention only for the schedule and legacy Pages); interval watch **failed** (section 3); +30 min still running when this record was written |
| Legacy GitHub Pages | run 49771380114 "pages build and deployment": **ran** (card A5 is still open) |
| Cloudflare Workers Builds | check "Workers Builds: defiscoring": **ran and deployed** version `eb7687f8-30fc-4785-a958-27e163077a40` at 10:13 UTC, before the Actions upload at 10:15 UTC (card A1 is still open) |

## 2. Artifacts (GitHub-recorded digests)

| Run | Artifact | Bytes | Digest |
|---|---|---|---|
| Deploy 49771384836 | `deploy-candidate` | 61391964 | `sha256:efff185ad3cf9132f4701e72d65bb560f4e6e6e141e23d494366797a9f0c7616` |
| Deploy | `release-upload-1` | 736 | `sha256:5ea491839d859edf868b4eaeed313aaea9878b8a442669453ae2da1d57591f48` |
| Deploy | `release-verify-1` | 537 | `sha256:5db73df07f3be55c76b99a9d121d36a90071881237e9e8daf60b482eafc5db8f` |
| Deploy | `release-record` | 1343 | `sha256:6a19d17cd3f0141ebc02517f9509eff3b4c6e1f6bed2d20a2befb98da838b3bf` |
| Pages 49771384429 | `dist` | 61255408 | `sha256:3dcb2e51d8d8828af658e78ace9aa2b168829393ad5276241df64dddb5d58cce` |
| Pages | `dist-files` | 107583 | `sha256:ca85ca0c4af9829c6b6cfe2c0472d046945aa850980bad52c8ec451b2e2258e5` |
| Pages | `pages-release-upload-1` | 470 | `sha256:7082caa8b22b26757d7d975dabfa4a1736b64588ab574bbfea83ae53e8ae8d85` |
| Pages | `pages-release-verify-1` | 459 | `sha256:e5c812479b7df3c3db778f050cec407e8f2144e13e427d4fa9e7fab8e7252c62` |
| Pages | `pages-release-record` | 817 | `sha256:89413abd0685994a57677bb9a7aafd52a17d1d776504a2fd445d1ac1c344b5b6` |
| Tests 49771384248 | `node-readiness` | 2776 | `sha256:25e8134483f445fecabdfdb3534613be37347c47e819041c9ae32c7d20b2a629` |

The deploy upload job downloads `deploy-candidate` with `digest-mismatch: error` and re-verifies the site and bundle digests before uploading (release check 42; `deploy.yml`). The Pages jobs recompute the `dist` digest before the production upload.

The same tree, built locally from this commit with `npm run build` (synthetic fixtures, no credentials), holds 2402 files. All of them are inside the publish manifest, including the base-name rule added with this record (release check 41).

## 3. Checks at this commit

| Check | Result | Note |
|---|---|---|
| Tests result (aggregate) | success | the single required-check candidate from #919; see section 4, R1 |
| Worker integration suite | success | |
| Site build, deploy dry-run and browser checks | success | |
| Deploy: candidate (schema gate) | success | |
| Deploy: upload, verify, release-record | success | the end state reads `published-verified` once the record artifact is opened |
| Pages: build, parity with Jekyll, still current main, production upload, verify production, release record, result | success | |
| Attest: scheduled attestation kept its interval | **failure** | `schedule-overdue: last completed scheduled run 2026-12-16T07:03:28Z is 3.2 h old (allowed 3 h)` (#573, card A6) |
| Attest: scheduled run of 07:03 UTC at `580e24bb` | **failure** | `production-unknown-release` (/health reported release null; /release.json was the HTML fallback), `publisher-unidentified`, `legacy-pages-building`, `schedule-gap` (2 of 24 scheduled runs in 24 h; longest gap 20.5 h), and `ATTEST_HEARTBEAT_URL is unset` |
| Attest: settle check +5 min (10:21 UTC) | success | release evidence `attention: schedule-overdue, schedule-gap, legacy-pages-building`. The `unknown-release` and `publisher-unidentified` findings of 07:03 are gone: production now serves the stamped Actions upload of this commit |
| Attest: settle check +30 min | pending | the second read after Workers Builds and the Actions upload have both run; it decides whether this commit counts toward card A2 |

Runner warning on every job: `actions/checkout@11bd719…` targets Node.js 20 and is forced onto Node.js 24. An action update goes through Dependabot and `scripts/action-compat.mjs` (release check 47). It is not done here.

## 4. Unresolved owner actions

None of these can be done from a session. The steps are in the 2026-12-14 record's section 9 and in the issues named.

| | Action | Evidence that it is still open |
|---|---|---|
| A1 | Remove the Workers Builds production deployment, or switch it to `versions upload`, and decide on previews (#548) | Workers Builds deployed its own version at 10:13 UTC for this commit, and the 07:03 attestation found an unstamped production (`publisher-unidentified`) |
| A2 | First Actions-only release with checks at 0, 5 and 30 minutes (#548) | needs A1 first; today's settle checks run against two publishers |
| A3 | D1 migrations and `D1_SCHEMA_READY_THROUGH` (#126, #82) | the #919 sweep report says production D1 is at `0015`, not `0039` |
| A4 | Move the deploy token to the `production` environment, add the branch rule, and protect `main` with required checks (#78) | repository setting, not readable here |
| A5 | Decide the GitHub Pages role, then set the source to None (#583) | "pages build and deployment" ran for this commit; `legacy-pages-building` |
| A6 | Attestation cadence (#573), plus `ATTEST_HEARTBEAT_URL` | `schedule-gap` 20.5 h and `schedule-overdue`; heartbeat unset |
| R1 | Choose the one required check and enable the merge queue (release checks 15, 17) | #919 added the "Tests result" aggregate on main; open #698 proposes a separate `ci.yml` "CI verdict" on `pull_request` and `merge_group`. Branch protection should require one of them, after #698 is merged or closed |
| R2 | #585 option A/B/C: how a same-commit, older Worker version is told apart from the current one (release check 30) | open #915 implements option A |

## 5. How to refresh this record

1. `gh api "repos/DeFiScoring/website/actions/runs?head_sha=<sha>"` for the runs.
2. `gh api repos/DeFiScoring/website/actions/runs/<id>/artifacts` for the digests.
3. `gh api "repos/DeFiScoring/website/commits/<sha>/check-runs?per_page=100"` and each failing check run's `/annotations` for the causes.
4. Download the `release-record` artifact of the deploy run for the upload's `artifact_digest`, `site_sha256`, `bundle_sha256` and end state.
5. Do not dispatch a workflow to produce evidence. A verify-only re-run is card A2's step, for the owner.
