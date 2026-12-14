# Release evidence and CI baseline

Follow-up to #133 (#291 attestation, #297 ledger). Owner of this slice: Session 08. Schemas are coordinated with Session 04 (#468, `deploy.yml`) and Session 03 (#291/#297, #86/#467 Pages). This change does not edit `deploy.yml` or `pages.yml`.

## What it adds

- **`scripts/release-evidence.mjs collect`** replaces `gh run download … 2>/dev/null || true` in `attest.yml`. Each deploy run on `main` is classified by what happened to its `release-record` artifact:

  | State | Meaning | Ledger effect |
  |---|---|---|
  | `present` | downloaded, schema-1 record | in the ledger |
  | `absent` | the run uploaded no `release-record` (it predates #132, or was cancelled before the record job) | known gap |
  | `expired` | past retention (listing says `expired`, or the download answers 410) | known gap, permanent |
  | `unreadable` | downloaded, but not a schema-1 record (or not a zip) | read failure |
  | `mismatched` | downloaded and parsed, but it names another run id, attempt or commit than the run it was listed under (#585) | read failure; the record is left out of the ledger |
  | `permission-denied` | 401, or 403 with no rate-limit signal | read failure |
  | `rate-limited` | 429, or 403 with `x-ratelimit-remaining: 0` or `retry-after` | read failure |
  | `not-found` | 404 listing a run's artifacts (deleted run, or no access) | read failure |
  | `fetch-failed` | network error, timeout, 5xx | read failure |

  A record is compared with the run it was listed under (#585), field by field, and the row's `detail` names what differs:
  - `run.id`: always. A record that names no run is not that run's.
  - `run.attempt`: when the listing states an attempt. A later attempt that never wrote a record leaves the earlier attempt's in place, and that record does not say what the later attempt did. This is the case that can happen today; the other two are defensive.
  - `commit`: against the listed head commit. Only a `verify_only` dispatch names another commit (its `commit` input), so only a `workflow_dispatch` run whose record says `verify_only` is exempt.

  `verify.expected_release` is not compared here. A run can record a smoke check that named another commit; that release is live and `published-unverified`, and dropping its record would hide it. The ledger already refuses to count such a check (#553).

  A refused listing of the runs themselves is recorded as `listing: <state>`. "No runs" and "runs could not be listed" are therefore different results, and an empty ledger built from an unread set is reported as *unread*, not *no releases*.

- **`scripts/release-evidence.mjs report`** combines `attestation.json`, `ledger.json` and `fetch-report.json` with four more reads, all read-only, into `evidence.json`. The extra reads are the served identity (a second read of `/health` and `/release.json`, and `/`), the attestation workflow's scheduled runs, the `attestation` artifact of the earlier scheduled runs (#573), and GitHub's `pages-build-deployment` runs. The report gives:
  - **Production:** the attestation state, its age and freshness, and whether the Worker (`/health`) and static stamp (`/release.json`) agree. Freshness is one of (#586):
    - `fresh`: `checked_at` is a time, at most 2 h old (`--max-age-hours`) and at most 5 minutes ahead of the report's clock (`--max-skew-minutes`);
    - `stale`: older than the limit (`attestation-stale`);
    - `future`: ahead of the report's clock by more than the skew budget (`attestation-time-future`);
    - `invalid`: `checked_at` is absent or not a timestamp string (`attestation-time-invalid`);
    - `missing`: no attestation (`attestation-missing`).

    All four findings are `unknown`. A limit that is not a number never reads as fresh, and the CLI rejects one: `--max-age-hours` must be more than 0 and `--max-skew-minutes` 0 or more, otherwise it prints usage and exits 2.
  - **Second read of the stamps (#586).** The attestation reads `/health` and `/release.json` once. The report reads both again (`worker_identity`, `static_identity`) and compares each with what the attestation read. A stamp that was there and is not found again is lost evidence, not agreement:

    | Finding | Severity | The report's own read |
    |---|---|---|
    | `worker-identity-changed` | `attention` | `/health` names another commit |
    | `worker-stamp-missing` | `attention` | `/health` answers `release: null`, HTML, another answer below 500 that is not 200 JSON, or a body that is not a JSON object |
    | `worker-stamp-unreachable` | `unknown` | `/health` gives no answer or a 5xx |
    | `static-identity-changed` | `attention` | `/release.json` names another commit |
    | `static-stamp-missing` | `attention` | `/release.json` answers the HTML fallback, another answer below 500 that is not 200 JSON, or JSON with no commit id |
    | `static-stamp-unreachable` | `unknown` | `/release.json` gives no answer or a 5xx |

    Each finding names the path, the answer and the commit the attestation read. The second read is made once, with no retry. A report run without `--base` makes no second read and says `not probed`.
  - **Static identity:**
    - `worker-deploy` for `{"sha"}`, written by `deploy.yml`;
    - `pages-build` for `{"sha","built_at"[,"head_sha"]}`, written by `scripts/build-site.mjs` in #86/#467;
    - `pr-build-served` when `head_sha ≠ sha` (a pull-request merge build in production);
    - `served_by: github-pages` when `x-github-request-id` or `server: GitHub.com` is present.
  - **Rollback target basis.** The target is the newest verified ledger entry, in publication order (the upload's `finished_at`, never the record's `generated_at`; #553). An entry counts only if its smoke record is about that upload and it names a Worker version id and an artifact digest. It is `confirmed` only if every deploy run after it was read. A newer run whose record was unread or expired makes it `unconfirmed`, because that run may be a newer verified release or an upload with an uncertain outcome.
  - **Serving release (#584).** The ledger names the Actions run that published the commit production serves, with that run's end state and the latest check of its upload (`last_verify`: the run's own smoke check, or a later `verify_only` dispatch, passed or failed).
    - `served-run-unverified`: that run did not end `published-verified` or `verify-rerun-passed`, or its record says so on a smoke record the ledger does not accept as being about its upload (`verification_gap`, #553). It is `attention` when the end state is known and `unknown` when none is on record. The finding names the run and its end state.
    - `served-run-reverify-failed`: the run ended verified, and the latest check of its upload failed. It is `attention` for a failed assertion and `unknown` when the host gave no answer.
    - The rollback target is recovery information. A verified earlier release, on another commit or an earlier version of the same commit, is never evidence about the release being served, and a failed `verify_only` check does not change the rollback target (#553 decides what can be one).
    - `served-run-other-host` (#585): the run ended verified, and the check behind that (`verified_base`: the run's own smoke check, or the latest passing `verify_only` check) was made against another host than the attested one. It is `attention` when both hosts are on record and differ, and `unknown` when the record or the attestation names none. Hosts compare without trailing slashes and without regard to case. A later passing check against another host therefore reads as not verified here until one passes against the attested host.
    - Limits: in a `mixed` state only the Worker's run is examined (the verdict is `attention` already); a `verify_only` run that left no smoke record names no check and marks nothing.
  - **Serving version (#585).** `/health` and `/release.json` name a commit and never a Worker version id, so the report cannot read which version serves. The serving run is the newest ledger entry for the served commit. `serving_version` and the summary's "Serving version" row say what is on record:
    - `identity: by-commit`: the ledger holds one published version of the served commit. Its version id and run are shown as known by commit, not as read from production.
    - `identity: unverified`: the ledger holds more than one published version of the served commit (`candidates`). `served-version-unverified` lists them. It is `unknown` unless every one of them is verified; then whichever serves is a verified version and the finding is `info`, which does not block `verified`. A later verified version does not settle it: nothing read from production tells the versions apart, and it clears when the served commit changes.
    - `served-commit-run-unrecorded` (`unknown`): a run for the served commit left no record (`absent` or `expired`) and was still active after the serving upload finished, by its `updated_at` or `created_at`. It may have published another version of that commit. A run that ended before the serving upload finished stays a known gap. The finding clears when the run's record job is re-run and writes a record, or when the served commit changes.
    - A version is "verified" here by the same rule as the serving run: end state, binding to its upload, latest check, and the attested host.
    - Limits: versions are counted per ledger entry, and the ledger keeps one entry per run, so two uploads made by two attempts of one run are one entry; a version published outside the deploy workflow for the same commit is not in the ledger at all (#548).
  - **#468 states:** an `outcome-uncertain` upload is surfaced as `upload-outcome-uncertain` (attention). The ledger counts it as live since 58b85a0, so it is usually the current entry and the finding says the current release may or may not be served. A ledger that drops the state still gets the "after the latest recorded release" finding, where "after" is by publication order: a regenerated record of an older run is not a newer upload. It is never a rollback target. `superseded` is ignored.
  - **Scheduled attestation (#573):** whether a `schedule` run on `main` was observed, and whether the schedule is keeping its interval. The run list is asked for by event and branch (the newest 100 scheduled runs on `main`).
    - `schedule-not-observed` (`unknown`): no scheduled run on `main` at all.
    - `schedule-unknown` (`unknown`): the run list could not be read (refused, rate-limited, no answer, or not a run list). The earlier runs are then not read either.
    - `schedule-gap`: runs are missing from the last 24 h, or two consecutive runs are further apart than three intervals. The finding names the count against the slots expected and the longest gap with both ends. Slots are expected only since the first scheduled run in the list, so a schedule first seen 5 h ago is judged on 5 slots. It is `attention` when the longest gap is over three intervals or fewer than half the expected runs happened, and `info` for a smaller shortfall, which does not block `verified`.
    - `schedule-overdue` (`attention`): the last *completed* scheduled run, not counting the run the report is in (`GITHUB_RUN_ID`, or `--run-id`), is more than three intervals old. The newest listed run is usually the report's own run, still in progress, and says nothing about the runs before it.
    - Limit: all of this is read from inside the workflow. When no run starts, no report is written and nothing here says so; see the open decision below.
  - **Observations (#573).** `observations` keeps the attempt apart from the last observation that got an answer:
    - `last_attempt_at` and `last_attempt_state`: the attestation this report was given.
    - `last_good_observation_at`, `last_good_state`, `last_good_run_id`: the latest attestation whose state is not `unreachable`. It is this report's own attestation (`last_good_run_id: null`) or the one an earlier scheduled run left in its `attestation` artifact. Earlier runs are read newest first and reading stops at the first that got an answer, or after `--history` runs (30). With an answer in hand only the previous run is read.
    - `consecutive_unreachable`: how many attestations in a row, this one included, got no answer. `attestation-unreachable-repeated` (`attention`) at three; one or two stay the `unknown` they were. A run whose artifact could not be read neither counts nor ends the row.
    - `previous_run`: what the completed scheduled run before this one left. `evidence-missing` (`attention`) when it uploaded no `attestation` artifact, the artifact has expired or is not a zip, or it lacks a readable `attestation.json` or `evidence.json`. `evidence-unread` (`unknown`) when the artifact could not be fetched, which is not a claim that it is missing.
    - `--fail-on <code,…>` ends the report step with exit 1 when one of the named findings is present and not `info`. It accepts the seven findings of these two bullets and nothing else; another code, or `--fail-on` with no code at all (no value, or an empty one such as an unset variable), is a usage error (exit 2). `attest.yml` does not pass it: see "Proposed check names".
  - **Legacy GitHub Pages:** `pages-build-deployment` activity over 30 days, and the retirement evidence below.
  - **Verdict:**
    - `verified` requires all of: a fresh `match`; both stamps found again unchanged on the report's own read; a `github-actions` publisher; **the serving run itself verified**, meaning the run that published what production serves ended `published-verified` or `verify-rerun-passed`, on a smoke record about its own upload and against the attested host, and the latest check of that upload did not fail; every record read and matching its run; no unrecorded run for the served commit after the serving upload; no unverified version of the served commit on record beside the serving one; the rollback target `confirmed`; the schedule observed, its run list read, no gap above `info` and no overdue run; fewer than three unreachable attestations in a row; the previous scheduled run's evidence found; and Pages quiet with no findings.
    - A `confirmed` rollback target does not make the serving release verified. A release that failed verification is `attention` whether or not an earlier release passed.
    - Otherwise the verdict is `attention` if any finding needs attention, else `unknown`.

- **`scripts/attest.mjs` keeps a mismatch that one endpoint states (#573).** The attestation used to answer `unreachable` (exit 0) as soon as either endpoint, or the compare API, gave no answer, whatever the other had said. Now:

  | What answered | What did not | State |
  |---|---|---|
  | `/health` says `release: null`, or `/release.json` is the HTML fallback | the other endpoint | `unknown-release` |
  | both endpoints, with different commits | the compare API, for one or both | `mixed` |
  | a commit that is not on `main` | the other endpoint, or the compare API for the other commit | `ahead/unknown-commit` |
  | one endpoint, on an older commit of `main` | the other endpoint | `behind` |
  | one endpoint, on `main`'s head or on a commit the compare API could not place | the other endpoint | `unreachable`, as before |
  | both endpoints, on one commit | the compare API | `unreachable`, as before |
  | nothing | both endpoints | `unreachable`, as before |

  The first four exit 1. Their `attestation.json` carries `partial: true` and `unanswered` (what gave no answer), the reason ends with it, and the job log has a warning for it beside the error. When one endpoint is down the commit the other reports is now placed in `main`'s history, which is one more compare request. The ledger does not say a component that gave no answer "reports no commit": with the other component on an Actions release, the publisher is `unknown`.

- **`scripts/ci-baseline.mjs`**, which reports:
  - per workflow: runs, with failed, skipped and cancelled counted apart; failure, cancellation and skip rates over completed runs, plus a failure rate over runs that actually ran (skipped and cancelled excluded); elapsed time (median, p90 and max, from `run_started_at`, so queue time is excluded; skipped runs excluded);
  - deploy-publish outcomes: `skipped` with the failed gate, `ran-*`, `no-jobs` (cancelled before any job started), and `jobs-unread`;
  - Pages push runs (`pages.yml`, read by default): `published` (upload and verify green), `superseded` (early or late head check, or a legacy run that failed at "Pre-upload — still the current main"), `not-published` (nothing was sent) and `failed` (the upload failed, was interrupted, or did not verify). See docs/release-guards.md;
  - failing-suite frequency, from the "── suite" and "FAIL" lines of `test/run.mjs` in failed job logs;
  - verified releases from release records. With no records, the count is *unknown*, not zero.

## Open decision (#585): which version is serving

Not decided here. The report learns the served commit from production and the version from the ledger. The owner's choice is between:

- **A.** The Worker reports its own version id on `/health` (a Wrangler version-metadata binding and one field in a public response; takes effect with the next deploy).
- **B.** The attestation job asks Cloudflare for the active deployment (a read-only credential in a workflow that holds no secret today; `test/release-evidence.mjs` asserts that it holds none).
- **C.** Neither: identity stays at commit level, and the report keeps saying so.

What is implemented is the part that is true under all three until A or B exists: the report states what the ledger has on record for the served commit and that the version was not read from production. It shows no served version id, compares none with `upload.version_id`, changes no Worker response and adds no credential. Under A or B, the "Serving version" row and `served-version-unverified` would give way to a comparison of the served version id with the record's.

Also left as they are: a run listed with conclusion `failure` whose record says `published-verified` is not cross-checked (the record's end state stands), and a mismatched record of the serving run leaves the ledger without that commit, as any unread record of the serving run does. The ledger step is given the fetch report (`--fetch-report`), so it does not call that commit "never published by the deploy workflow": the publisher is `unknown` and names the runs whose record could not be read, the report adds `publisher-unknown` (`unknown`) in place of `publisher-unidentified`, and the ledger step prints no error line for it. This happens while a re-run of the serving run is in progress, and until its record job has written a record. A deploy-run list that could not be read at all, and a run for the served commit that left no record (`absent`, `expired`), still read as `publisher-unidentified`.

## Open decision (#573): an alert that does not depend on this schedule

Not decided here. Every check above runs inside the scheduled workflow, so a schedule that stops firing is reported only by the next run that does start (`schedule-overdue`, `schedule-gap`). Something outside this schedule has to notice that no run started. The owner's choice is between:

- **(a)** an external dead-man's-switch that the workflow pings at the end of each run and that alerts when pings stop (needs a service, and its URL as a secret in a workflow that holds none today);
- **(b)** one of the Worker's existing cron triggers reading the public Actions API for the last completed attestation run and using the existing alert channel;
- **(c)** a second scheduled workflow at another minute, the weakest of the three because it shares GitHub's scheduler.

None of these is implemented: no second schedule, no alert channel and no secret was added, and the acceptance item "an alert that does not rely on this workflow's schedule is documented and has been exercised once by skipping a run" stays open. Why GitHub did not start most hourly slots (4 scheduled runs between 11 and 13 December 2026) is not known from the API either.

Also left for review:

- **Thresholds.** Three intervals for a gap and for an overdue run, half the expected runs for `attention`, three unreachable attestations in a row. They are parameters of `observeSchedule` and `buildEvidence`, not CLI options.
- **Red or advisory.** The schedule findings do not fail the hourly job; `--fail-on` is the switch (see "Proposed check names").
- **`behind` from one endpoint.** The issue names `unknown-release` and `mixed`. An older commit or a commit off `main` reported by the one endpoint that answered is kept by the same rule.
- **Not changed:** `attest.yml`'s upload step still accepts a run that wrote no file (`if-no-files-found: ignore`); the next run reports it as `evidence-missing`. The baseline step is still `continue-on-error`. Scheduled runs still share a concurrency group with `cancel-in-progress: true`; a run cancelled that way leaves no artifact and is reported the same way.

## Open for review (#586)

These are implemented as the issue states them and are not settled:

- **Severity of a lost stamp.** A stamp that is missing on the second read is `attention`, which is how the attestation's own `unknown-release` (HTML fallback, `release: null`) is reported. The audit's wording asks for it to be inconclusive, which would be `unknown`. Neither gives `verified`.
- **Limits.** Freshness stays 2 h and the skew budget is 5 minutes. Both are parameters of the report (`--max-age-hours`, `--max-skew-minutes`).

## Baseline at main `727df06` (read 2026-12-10, last 50 runs on `main`, 2026-08-29 → 2026-12-10)

| Workflow | Completed | Failure rate | Cancelled | Median | p90 |
|---|---|---|---|---|---|
| Deploy to Cloudflare (`deploy.yml`) | 50/50 | 0.48 | 0.16 | 59 s | 123 s |
| Tests (`tests.yml`) | 50/50 | 0.16 | 0.36 | 37 s | 93 s |

- **Deploy publish step:**
  - 18 ran and succeeded;
  - 11 ran and failed (the last was run 48422877943, 2026-12-09);
  - 13 were skipped because the `test` gate failed;
  - 8 were cancelled before any job started.
- **Failing suites:** all 8 readable failed `tests.yml` logs fail in `coverage-inventory` (`auth-google.js` unlisted, #328), and nothing else.
- **Verified releases:** unknown. No `release-record` artifact exists yet, because the record job arrives with #284/#468.
- **Scheduled attestation:** **not observed.** `attest.yml` has 9 runs, all `pull_request` fixture runs. GitHub runs `schedule` only for workflows on the default branch, so the first hourly run will follow the merge of #291.
- **Legacy GitHub Pages: still building.**
  - `pages-build-deployment` has 31 runs in 30 days, 12 of them successful.
  - The last success was on `727df06` at 2026-12-10T00:40:52Z.

## Proposed check names

| Check | Where | Gate |
|---|---|---|
| `Attest production release / Attestation fixtures` | `attest.yml`, PRs touching these files (exists) | PR check |
| `Attest production release / Production release vs main` | `attest.yml`, hourly + dispatch (exists) | not a PR check; red when production ≠ main |
| `Release evidence: records complete` | step in the hourly job | report-only until the owner promotes it |
| `Release evidence: rollback target confirmed` | step in the hourly job | report-only |
| `Legacy GitHub Pages: no builds while main moves` | step in the hourly job | report-only; fails after retirement |
| `Legacy GitHub Pages: not answering production` | step in the hourly job | report-only; fails after retirement |
| `Scheduled attestation: interval kept` (`schedule-gap`, `schedule-overdue`) | step in the hourly job | report-only; `--fail-on schedule-gap,schedule-overdue` |
| `Scheduled attestation: answered and left its evidence` (`attestation-unreachable-repeated`, `evidence-missing`) | step in the hourly job | report-only; `--fail-on attestation-unreachable-repeated,evidence-missing` |

The last six are reported in `evidence.json` and the job summary today. Promoting them to failing steps is an owner decision, taken after the first scheduled runs show the noise level. For the two schedule rows the report already has the switch: adding `--fail-on` with those codes to the "Release evidence" step makes it exit 1 for them (#573). With 2 of 24 hourly slots running, as on 13 December 2026, that step would fail on every run.

## Legacy GitHub Pages retirement evidence

"Legacy" means GitHub's own `pages-build-deployment`, which runs on every push while Pages is enabled. It is not the Cloudflare Pages workflow `pages.yml` from #86/#467. Retirement is evidenced when all of these hold:

1. **Owner action:** Pages is disabled under repository Settings → Pages. `GET /repos/{owner}/{repo}/pages` then answers 404. This is owner-run; this session's proxy refuses that endpoint.
2. **No build while main moves.** `legacy_pages.retirement_evidence` is `met`: no `pages-build-deployment` run for 14 days, with at least one push to `main` in that window. Quiet without pushes is `quiet-without-pushes`, which is not evidence.
3. **No GitHub Pages answer.** No hourly evidence for 7 days (168 runs) has `static_identity.served_by: github-pages`.
4. **DNS (owner):** apex and `www` have no CNAME to `*.github.io`. The repository already has no `CNAME` file (docs/DEPLOYMENT.md).
5. **Repository:** removing `github.toml` (Pages/Netlify-style config) is an owner decision. It is inert for Cloudflare.

## Schema contract (Session 04, #468)

The release record fields read here, all `schema: 1`, are listed below. A change to any of them needs a schema bump.

| Field | Values read |
|---|---|
| `commit` | compared with the listed run's head commit (#585) |
| `run` | `.id`, `.attempt` (both compared with the listed run, #585), `.verify_only` |
| `end_state` | `published-verified`, `published-unverified`, `verify-rerun-passed`, `outcome-uncertain`, `superseded`, `not-published` |
| `candidate` | `.artifact_id`, `.artifact_digest` (used when the upload receipt carries none) |
| `upload` | `.version_id`, `.finished_at`, `.attempt`, `.artifact_id`, `.artifact_digest` |
| `verify` | `.checked_at`, `.expected_release`, `.attempt`, `.failing_checks`, `.unreachable` (a failed check that got no answer, #584), `.base` (the host the check was made against, #585) |
| `generated_at` | to choose between two records of the same run and attempt, and as the latest time an upload with no receipt can have finished (a `verify_only` check after it settles that entry); never for order (#553) |

The artifact must be named `release-record` and contain `release-record.json`.

**Open schema question.** Two digest formats describe the static build:
- `deploy.yml`'s `release-manifest.json` uses `scripts/release-assets.mjs dirDigest`: sha256 over path, NUL, bytes, NUL.
- `pages.yml` uses `find | sort | sha256sum | sha256sum`.

The same `_site`/`dist` gives different digests, so the two cannot be compared. One algorithm needs an owner.

## Run

```
node test/attest.mjs                  # offline; 49 checks
node test/release-evidence.mjs        # offline; 304 checks
node test/release-ledger.mjs          # offline; 93 checks
node test/ci-baseline.mjs             # offline; 38 checks
node scripts/ci-baseline.mjs --repo <owner/name> --logs 10 --out baseline.json   # read-only, needs GH_TOKEN
```
