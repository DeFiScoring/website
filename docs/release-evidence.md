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
  - `conclusion`: when the listing states one. A run listed `failure`, `cancelled` or `timed_out` whose record says it ended verified (`published-verified`, `verify-rerun-passed`) is not that record's run. A run still in progress (no conclusion) is not compared, and a failed run whose record says it did not verify matches.

  `verify.expected_release` is not compared here. A run can record a smoke check that named another commit; that release is live and `published-unverified`, and dropping its record would hide it. The ledger already refuses to count such a check (#553).

  A refused listing of the runs themselves is recorded as `listing: <state>`. "No runs" and "runs could not be listed" are therefore different results, and an empty ledger built from an unread set is reported as *unread*, not *no releases*.

- **`scripts/release-evidence.mjs report`** combines `attestation.json`, `ledger.json` and `fetch-report.json` with four more reads, all read-only, into `evidence.json`. The extra reads are the served identity (a second read of `/health` and `/release.json`, and `/`), the attestation workflow's scheduled runs, the `attestation` artifact of the earlier scheduled runs (#573), and GitHub's `pages-build-deployment` runs. With `--second-publisher` it also reads the check runs of the served commits (#548, below). The report gives:
  - **Times (#586).** Every time the report compares is an ISO-8601 date-time with a zone: `2026-12-10T11:30:00Z`, optionally with fractional seconds, or with a `+hh:mm`/`-hh:mm` offset (`isoTimeMs`). A time with no zone (which `Date.parse` reads in the runner's local zone), an RFC-2822 string such as `Thu, 10 Dec 2026 11:30:00 GMT`, and an impossible date such as `2026-02-30` (which `Date.parse` rolls over into March) are not times. This holds for the attestation's `checked_at`, the report's own clock, the scheduled runs' `created_at` and the `checked_at` that earlier runs left.
  - **Production:** the attestation state, its age and freshness, and whether the Worker (`/health`) and static stamp (`/release.json`) agree. Freshness is one of (#586):
    - `fresh`: `checked_at` is a time, at most 2 h old (`--max-age-hours`) and at most 5 minutes ahead of the report's clock (`--max-skew-minutes`);
    - `stale`: older than the limit (`attestation-stale`);
    - `future`: ahead of the report's clock by more than the skew budget (`attestation-time-future`);
    - `invalid`: `checked_at` is absent or not a time as defined above, or the report's clock is not one (`attestation-time-invalid`);
    - `missing`: no attestation (`attestation-missing`).

    All four findings are `unknown`. The CLI rejects a limit that is not a number: `--max-age-hours` must be more than 0 and `--max-skew-minutes` 0 or more, otherwise it prints usage and exits 2. `buildEvidence` refuses one itself too, for callers other than the CLI: an age limit that is not a finite number more than 0 (`Infinity`, `0`, negative, `NaN`, a string) or a skew budget that is not a finite number 0 or more gives `evidence-limits-invalid` (`unknown`), and the limit is one no time can meet (`stale` or `future`), never `fresh`.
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
    - `served-run-check-future` (`unknown`): the check that verified the run (the ledger entry's `verified_at`) or the latest check of its upload (`last_verify.checked_at`) is dated more than the skew budget after the report's clock. The ledger keeps the newest check by time, so a passing check dated in the future would otherwise outrank every real check made after it.
    - `served-run-check-time-invalid` (`unknown`): either of those two times is present but is not an ISO time with a zone (`2099-01-01`, `2099-01-01T00:00:00`, an RFC 2822 date). The ledger orders checks with a lenient parser, so such a time could rank as the latest check while escaping the future-date test.
    - The rollback target is recovery information. A verified earlier release, on another commit or an earlier version of the same commit, is never evidence about the release being served, and a failed `verify_only` check does not change the rollback target (#553 decides what can be one).
    - `served-run-other-host` (#585): the run ended verified, and the check behind that (`verified_base`: the run's own smoke check, or the latest passing `verify_only` check) was made against another host than the attested one. It is `attention` when both hosts are on record and differ, and `unknown` when the record or the attestation names none. Hosts compare without trailing slashes and without regard to case. A later passing check against another host therefore reads as not verified here until one passes against the attested host.
    - Limits: in a `mixed` state only the Worker's run is examined (the verdict is `attention` already); a `verify_only` run that left no smoke record names no check and marks nothing.
  - **Serving version (#585).** `/health` and `/release.json` name a commit and never a Worker version id, so the report cannot read which version serves. The serving run is the newest ledger entry for the served commit. `serving_version` and the summary's "Serving version" row say what is on record:
    - Without a version id from production (until the decision-A binding is deployed, see below): `version_identity: unverified`, with `version_identity_reason`.
    - `identity: by-commit`: the ledger holds one published version of the served commit. Its version id and run are shown as known by commit, not as read from production. The summary row starts with "version identity unverified", and `served-version-identity-unverified` (`info`) says the same in the findings. Being `info`, it neither blocks `verified` nor gives it: the verdict is what it would be under option C below.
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
    - `schedule-unknown` (`unknown`) also when a scheduled run's `created_at` is not a time, or lies more than the skew budget after the report's clock. Such a run is left out of every count and listed in `schedule.invalid_runs`: a run the list cannot place in time may be one that fired or one that did not. A report clock that is not a time gives `observed: null` and the same finding.
    - Limit: all of this is read from inside the workflow. When no run starts, no report is written and nothing here says so. The `schedule` subcommand below is the same check for another trigger to run; see also the open decision below.
  - **Observations (#573).** `observations` keeps the attempt apart from the last observation that got an answer:
    - `last_attempt_at` and `last_attempt_state`: the attestation this report was given.
    - `last_good_observation_at`, `last_good_state`, `last_good_run_id`, `last_good_time_basis`: the latest attestation whose state is not `unreachable`. It is this report's own attestation (`last_good_run_id: null`) or the one an earlier scheduled run left in its `attestation` artifact. Earlier runs are read newest first and reading stops at the first that got an answer, or after `--history` runs (30). With an answer in hand only the previous run is read.
    - The time of an observation is its `checked_at` (`time_basis: checked-at`) only when that is a time and not ahead of the report's clock. Otherwise an earlier run's observation is placed at the run's own `created_at` (`run-created`), or has no time when that is not a time either, and `schedule-unknown` names the run and what it carried. A `checked_at` that is not a time is never shown as `last_good_observation_at`. This report's own attestation has no other time to fall back on; its `checked_at` stays the last attempt's time and has its own findings.
    - `consecutive_unreachable`: how many attestations in a row, this one included, got no answer. `attestation-unreachable-repeated` (`attention`) at three; one or two stay the `unknown` they were. A run whose artifact could not be read neither counts nor ends the row.
    - `previous_run`: what the completed scheduled run before this one left. `evidence-missing` (`attention`) when it uploaded no `attestation` artifact, the artifact has expired or is not a zip, or it lacks a readable `attestation.json` or `evidence.json`. `evidence-unread` (`unknown`) when the artifact could not be fetched, which is not a claim that it is missing.
    - `--fail-on <code,…>` ends the report step with exit 1 when one of the named findings is present and not `info`. It accepts the seven findings of these two bullets and nothing else; another code, or `--fail-on` with no code at all (no value, or an empty one such as an unset variable), is a usage error (exit 2). `attest.yml` passes all seven codes: schedule gaps, repeated outages and missing or unreadable evidence fail that step. Other findings remain advisory.
  - **Smoke streak (#84).** `smoke.consecutive_unverified` counts the deploy records read that ended `published-unverified` in a row, newest first (`consecutiveUnverified()` in `scripts/release-record.mjs`): the first `published-verified` or `verify-rerun-passed` ends the row, and `not-published` neither counts nor ends it. `smoke.records_read` says how many records that was taken from. Two or more is `smoke-unverified-repeated` (`attention`; the limit is `maxConsecutiveUnverified`). The summary has a "Smoke streak" row. It is kept apart from `consecutive_unreachable` (attestation answers) and from score-data freshness, which this report does not read (admin health and `job_runs` `last_success_at` carry it). It is not one of the `--fail-on` codes.
  - **A release that did not stay, and a second publisher (#548).** Workers Builds (Cloudflare's Git integration) also deploys each `main` commit, about a minute after the Actions upload, so a release can verify and then be replaced.
    - `release-displaced` (`attention`): each observation on hand with a usable time (this attestation, and the earlier runs' attestations read above) is set against the ledger entry published last before it. When that entry ended verified, the observation is at most 30 minutes after its upload finished, and it found an unidentified release (`unknown-release`) or another commit on either marker, the release was displaced. The finding names the verified run, version and upload time, and the first such observation with its time, offset in minutes and settle-check label. `displacements` in `evidence.json` lists every one. An observation that got no answer displaces nothing, and a release that never verified is `served-run-unverified` instead.
    - Limit: the hourly report reads only the previous scheduled run's attestation when this one got an answer, and the schedule rarely lands within 30 minutes of a release. The finding is reliable when the report is given the settle checks (below), as its own attestation or as history.
    - `--second-publisher` (needs `--repo` and `checks: read`): reads `GET /repos/{repo}/commits/{sha}/check-runs` for the commits the attestation read and `main`'s head. A check run named `Workers Builds: <project>` (or from the app `cloudflare-workers-and-pages`) whose output does not name a `Preview URL`/`Preview Alias` and that succeeded or is still running is a production build: `second-publisher-build` (`attention`), with its version id (from `Version ID:` in the summary), its completion time and `displaced: true|false` (whether it finished after the Actions upload of that commit, as the ledger has it; `null` when either time is unknown). A failed, cancelled or skipped build published nothing. A read that failed (refused, rate-limited, no answer, not a list), a commit with more check runs than the one page of 100 read (`incomplete`), or a served commit that is not a full 40-character SHA (`not-a-full-sha`) is `second-publisher-unread` (`unknown`), never a clean result. Without `--second-publisher` the summary row says `not read` and nothing is reported.
  - **Branch policy (#549).** `--branch-policy` (needs `--repo`) reads `GET /repos/{repo}/branches/main` and `GET /repos/{repo}/rules/branches/main` and compares them with `docs/branch-policy.json`, using `compare` from `scripts/branch-policy.mjs`. A difference is `branch-policy-differs` (`attention`) and names what differs, for example `main-unprotected`. A read that failed is `branch-policy-unread` (`unknown`), never a match. The summary has a "Branch policy" row and `evidence.json` has `branch_policy`. It is not one of the `--fail-on` codes. These reads do not show who may bypass the rules: only an administrator can read that list.
  - **Legacy GitHub Pages:** `pages-build-deployment` activity over 30 days, and the retirement evidence below.
  - **Verdict:**
    - `verified` requires all of: valid limits; a fresh `match`; both stamps found again unchanged on the report's own read; a `github-actions` publisher; **the serving run itself verified**, meaning the run that published what production serves ended `published-verified` or `verify-rerun-passed`, on a smoke record about its own upload and against the attested host, and the latest check of that upload did not fail and is not dated in the future; every record read and matching its run; no unrecorded run for the served commit after the serving upload; no unverified version of the served commit on record beside the serving one; the rollback target `confirmed`; the schedule observed, its run list read, no gap above `info` and no overdue run; fewer than three unreachable attestations in a row; the previous scheduled run's evidence found; no displaced release; with `--second-publisher`, every commit's check runs read and no second publisher's production build; and Pages quiet with no findings. `info` findings (`served-version-identity-unverified`, a small `schedule-gap`, a `served-version-unverified` whose versions are all verified, `records-expired`) do not block it.
    - A `confirmed` rollback target does not make the serving release verified. A release that failed verification is `attention` whether or not an earlier release passed.
    - Otherwise the verdict is `attention` if any finding needs attention, else `unknown`.

- **`report --ranking-journey <verdict.json>`** (#759) adds the verdict of the seeded ranking journey. A hold, an unusable file or a verdict about another revision than the one served ends the report with exit 1. Without the option the row reads "not run". See `docs/ops/semantic-release-hold.md`.
- **`scripts/release-evidence.mjs schedule`** (#573): the schedule check on its own, for a trigger other than the schedule it watches. It lists the attestation workflow's runs (the same REST call as the report) and nothing else: no production read, no artifact download, so `actions: read` is enough. It prints one summary row and the schedule findings above (`schedule-overdue`, `schedule-gap`, `schedule-unknown`, `schedule-not-observed`), writes them with `--out`, and exits 1 when one named by `--fail-on` is present and not `info`:

  ```
  node scripts/release-evidence.mjs schedule --repo <owner/name> --workflow attest.yml --fail-on overdue,gap,unknown
  ```

  `--fail-on` takes the codes with or without their `schedule-` prefix; without it the command is advisory (exit 0). An unknown code, `--fail-on` with no code, a missing `--repo`, or a `--max-gap-intervals`/`--every-hours` that is not a number more than 0 is a usage error (exit 2). `--run-id` leaves out the run the command itself is in, as for the report.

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

## Decision (#585): which version is serving

**Owner decision (2026-12-16): option A.** The Worker reports its own version id on `/health` as `version`, from Wrangler's version-metadata binding. The other options were B (the attestation job asks Cloudflare, which needs a credential) and C (commit-level identity only).

The reading side is implemented:

- `scripts/attest.mjs` `readWorker` reads `version` as `version_id`. A value that is not a version id is kept as `version_invalid` and never used. Absent or `null` means the binding is not deployed.
- `identifyPublisher` (`scripts/release-ledger.mjs`) matches the ledger by version id first, then by commit, and returns `served_version_id` and `version_match`:
  - `matched`: a record of the served commit carries that version, and that entry is the serving run, even when it is not the newest for the commit;
  - `other-commit`: the version is recorded for a different commit;
  - `unrecorded`: no record names it;
  - `null`: production named no version id.
- The report:
  - **`matched`**: `serving_version.identity: by-version` and `version_identity: verified`, with no identity note and no `served-version-unverified`, because production says which version serves. A newer run for the commit without a record cannot be the source, so `served-commit-run-unrecorded` does not apply. The summary row names the version and run, "named by production on /health".
  - **`unrecorded`**: `served-version-unrecorded` (`attention`), with the versions on record for the commit. Never `verified`.
  - **`other-commit`**: `served-version-commit-mismatch` (`attention`).
  - **`worker-version-changed`** (`attention`): `/health` named one version to the attestation and another to the report's own read.
  - **No version id**: everything in "Serving version" above applies unchanged, with the reason "not deployed yet".

**Still to do, for S03 and the owner:** the binding in `wrangler.jsonc` (`"version_metadata": { "binding": "CF_VERSION_METADATA" }`) and the field on `/health` in `worker/index.js` (`version: env.CF_VERSION_METADATA?.id ?? null`). Both are shared files. The change takes effect with the next deploy. Until then every report reads as "no version id".

Also left as it is: a mismatched record of the serving run leaves the ledger without that commit, as any unread record of the serving run does. The ledger step is given the fetch report (`--fetch-report`), so it does not call that commit "never published by the deploy workflow": the publisher is `unknown` and names the runs whose record could not be read, the report adds `publisher-unknown` (`unknown`) in place of `publisher-unidentified`, and the ledger step prints no error line for it. This happens while a re-run of the serving run is in progress, and until its record job has written a record. A deploy-run list that could not be read at all, and a run for the served commit that left no record (`absent`, `expired`), still read as `publisher-unidentified`.

## Static release per component (S20; #584, #585, #570)

`/health` names the Worker's commit and `/release.json` the static site's. Before the Pages cutover the Worker's assets serve `/release.json`, so the Worker's deploy run is also the static release. After the cutover (#81, #570) Cloudflare Pages serves it, and the static release is a `pages.yml` run with its own record (`component: "pages"`) in its own ledger (`ledger.pages`).

Until S20 the report judged only the Worker: the static stamp was looked up in the Worker's entries, and the `verified` condition read only the Worker run's end state. After the cutover, a failed Pages release of commit X served behind a verified Worker release of X would have read `verified`. That is the #584 defect again, for the second component. The collector could not read Pages records either: `pages.yml` uploads `pages-release-record` / `pages-release-record.json`, and the collector only knew `release-record`.

**Declared topology.** `--static-publisher worker|pages`, or `RELEASE_STATIC_PUBLISHER`, on both `release-ledger.mjs` and `release-evidence.mjs report`. The default is `worker`, today's state. Any other value exits 2. Which value is true is a fact about Cloudflare routing, so it is declared, not guessed: switching to `pages` is part of cutover step 2–4 in `docs/pages-migration.md`, as the `RELEASE_STATIC_PUBLISHER` repository variable.

**Collector.** `collect --workflow pages.yml` reads the Pages artifact and file (`RECORD_SOURCES`). A record of the other component under a run is `mismatched` on `component`. A Worker record in a Pages run is not that run's record, and the reverse holds too.

**With `pages`:**
- The site's commit is matched against the Pages ledger only, never filled in from the Worker's. A served static commit with no Pages release on record is `publisher-unidentified` ("never published by the Pages workflow (pages.yml)").
- `static_release` (schema: `docs/schemas/release-evidence-static-release.schema.json`) carries the Pages run, its deployment id, its end state, its records coverage and the Pages rollback target. `verified` comes from that record alone.
- `verified` needs the Worker release and the static release to be verified, the Pages records to be complete, and a Pages rollback target to exist.

| Finding | Severity | When |
|---|---|---|
| `static-run-unverified` | attention (unknown with no end state) | The Pages run that published the served static commit ended `published-unverified` or `outcome-uncertain`, or its check was not about its upload |
| `static-run-reverify-failed` | attention (unknown if unreachable) | Its latest check failed after it was verified |
| `static-deployment-unverified` | unknown (info if all verified) | More than one Pages deployment of the served commit; `/release.json` cannot say which serves |
| `static-deployment-identity-unverified` | info | One deployment on record, known by commit only |
| `static-rollback-none` | attention | No verified Pages deployment to return to (a Worker rollback never names one) |
| `static-records-not-collected`, `static-records-listing-*`, `static-records-<read failure>` | unknown | Pages records not collected, not listed, or not read |
| `static-publisher-invalid` | unknown | `buildEvidence` given a value other than `worker` or `pages` |
| `static-publisher-inconsistent` | unknown | The ledger was built for one topology and the report declares the other |

**Partial deployment.** Worker B verified and Pages B not published, with the site still on verified A: the attestation is `mixed` (`production-mixed`, attention), and `static_release` shows that A is verified on its own record. One component published and the other did not, and the report says which.

**Workflow.** In `attest.yml`, both the scheduled `attest` job and the `settle` job collect `pages.yml` records into `records/pages`, with a second `collect --workflow pages.yml` step. The ledger walks sub-directories, so it builds the Pages ledger, while the report's `--dir` reads the top level only, so the smoke streak still counts Worker records alone. Both jobs pass `RELEASE_STATIC_PUBLISHER` from the repository variable, defaulting to `worker`. This is harmless before the cutover: with the variable unset, the Pages fetch report is not used. (Applied 2026-12-18 from `docs/handoffs/2026-12-18/S20-attest-pages-evidence.patch`, re-based onto the #548 settle-job guard.)

**What it does not do.** Pages checks run against the deployment's `pages.dev` URLs, so the binding is the deployment id on the record, not the production host. Production names no Pages deployment id.

Tests: `test/release-evidence-components.mjs`, with failure fixtures in `test/fixtures/release-evidence-components/cases.json`.

## External completion heartbeat (#573)

The owner selected an external heartbeat service on 15 December 2026. The
workflow is prepared for the Actions secret `ATTEST_HEARTBEAT_URL`; service
setup is pending. Use the service's HTTPS completion-ping URL. The URL is a
credential: store it only as that secret, never in issue comments or logs.
The helper sends one bounded GET, refuses redirects and prints no URL or
remote error text. With no secret, it prints a setup-pending warning.

**Who starts the hourly run (owner decision, 2026-12-24).** GitHub starts only a
few of the hourly runs, so an outside scheduler starts one every hour with the
input `hourly: true`. Such a run has the title "Hourly attestation (outside
scheduler)". The report counts it as an hourly run and the run pings. GitHub's
own schedule stays on as a second source. Setup:
`docs/ops/runbook-hourly-attestation.md`.

Configure the monitor to alert after three hours without an hourly ping, with
a notification recipient outside GitHub. The scheduled job pings after it writes and uploads
both `attestation.json` and `evidence.json`. A definite production mismatch
still pings: this monitor tracks completed observations, while the attestation
and evidence steps report mismatches, repeated outages and gaps separately.
Manual dispatches without `hourly`, and PR fixtures, do not ping or conceal a missed schedule.
Failed uploads or missing evidence suppress the ping. The CI baseline remains
best effort; it does not substitute for either required evidence file.

Before calling acceptance item 10 complete:

1. Create and enable the external monitor and notification recipient, store its
   ping URL as `ATTEST_HEARTBEAT_URL`, and confirm a scheduled run is received.
2. In a coordinated maintenance window, suppress a scheduled ping using the
   service's test controls, or withhold one run's ping long enough to exceed the
   monitor's configured deadline. Do not disable production deployment checks.
3. Confirm the external notification arrives without another Actions run. Record
   the last received ping, deadline, alert time and delivery channel, without
   the credential URL. Restore pings and confirm the recovery notification.

No service was provisioned and no missed-ping notification was exercised in
this change. Offline tests cover the sender and workflow conditions; they do
not prove delivery by an external service. Acceptance item 10 remains open.
Why GitHub missed the original hourly slots is still unknown.

Scheduled runs now finish instead of cancelling one another. Missing or empty
required evidence files fail the current job, and the artifact upload fails if
it finds no files. The evidence report fails on all seven schedule/observation
codes above. Thresholds remain three intervals for a long gap or overdue run,
fewer than half the expected runs for an attention finding, and three
consecutive unreachable observations.

## Settle checks after a release (#548)

A release is only shown to stay if production still serves it some minutes later. Workers Builds deployed `main` commits about a minute after the Actions upload (12-12 and 12-13), so a check right after the upload can pass and the release still be replaced. After each Actions release, and after removing Workers Builds' production deploys:

1. **+0 min:** the deploy run's own verify job (or `deploy.yml` `verify_only` dispatched right after it).
2. **+5 min and +30 min:** an attestation labelled as a settle check, against `main`'s head:

   ```
   node scripts/attest.mjs --base https://defiscoring.com --repo <owner/name> --main <sha> \
     --offset-minutes 5 --after-run <deploy run id> --json attestation.json
   ```

   `--offset-minutes <n>` (a whole number, 0 or more) and `--after-run <run id>` are written to `attestation.json` as `observation: { offset_minutes, after_run_id, label }` and shown as an "Observation" row in its summary and on the report's "Production" row. They change neither the state nor the exit code: anything but `match` exits 1 (`unreachable` exits 0 with a warning, as always, and proves nothing). A value that is not one is a usage error (exit 2).
3. Read the result: `match` at +5 and +30 min with the same commit. A `release-displaced` finding, `unknown-release`, or another commit within 30 minutes means a second publisher replaced the release; `--second-publisher` names its build.

The `settle` job in `attest.yml` runs steps 2 and 3 after every completed `Deploy to Cloudflare` run on `main` (`workflow_run`). By hand: `workflow_dispatch` of `deploy.yml` with `verify_only`, or the command above.

**Settle verdict (2026-12-17).** The job's colour comes from `scripts/settle-verdict.mjs`, not from the attestation's own exit code. The attestation compares production with `main`'s head at +5 or +30 min, and that raised false alarms on 16 Dec (runs 49933340008 and 49934699705, +5 min, `behind`):
- deploy run 49931893124 (`415a3acc`) skipped `upload` because main had moved on, still completed `success`, and triggered a settle check;
- production then rightly still served the last release, while the next deploy (`1e3b4946`) was still running.

The verdict judges the release the triggering run published, `github.event.workflow_run.head_sha`:

| Verdict | When | Exit |
|---|---|---|
| `not-published` | the run's `upload` job did not succeed; the attestation, ledger and report steps are skipped | 0 |
| `settled` | production serves the released commit (even if `main` has moved on) | 0 |
| `superseded` | production serves a later commit on `main`: a later release replaced it and settles itself | 0 |
| `displaced` | production serves an older commit, a build with no release stamp (`unknown-release`), a commit not on `main`, or mixed commits | 1 |
| `unknown` | production or the GitHub compare API did not answer; never clean, never displaced | 0, with a warning |

A job list that cannot be read fails the job: it is never taken as "published nothing". `settle.json` is uploaded with the other evidence. Tests: `test/settle-verdict.mjs`, which also runs the publish check as the runner does.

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
| `Scheduled attestation: interval kept` (`schedule-gap`, `schedule-overdue`) | step in the hourly job | failing step via `--fail-on` |
| `Scheduled attestation: answered and left its evidence` (`attestation-unreachable-repeated`, `evidence-missing`) | step in the hourly job | failing step via `--fail-on` |

All six are reported in `evidence.json` and the job summary. The last two rows now fail the evidence step; the first four remain advisory. With 2 of 24 hourly slots running, as on 13 December 2026, the schedule finding fails the step (#573).

## Legacy GitHub Pages retirement evidence

"Legacy" means GitHub's own `pages-build-deployment`, which runs on every push while Pages is enabled. It is not the Cloudflare Pages workflow `pages.yml` from #86/#467. Retirement is evidenced when all of these hold:

1. **Owner action:** Pages is disabled under repository Settings → Pages. `GET /repos/{owner}/{repo}/pages` then answers 404. This is owner-run; this session's proxy refuses that endpoint.
2. **No build while main moves.** `legacy_pages.retirement_evidence` is `met`: no `pages-build-deployment` run for 14 days, with at least one push to `main` in that window. Quiet without pushes is `quiet-without-pushes`, which is not evidence.
3. **No GitHub Pages answer.** No hourly evidence for 7 days (168 runs) has `static_identity.served_by: github-pages`.
4. **DNS (owner):** apex and `www` have no CNAME to `*.github.io`. The repository already has no `CNAME` file (docs/DEPLOYMENT.md).
5. **Repository:** `github.toml` (Pages/Netlify-style config) was removed with Jekyll (#79, owner decision: Jekyll is not kept).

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
node test/attest.mjs                  # offline; 68 checks
node test/release-evidence.mjs        # offline; 425 checks
node test/release-ledger.mjs          # offline; 123 checks
node test/ci-baseline.mjs             # offline; 38 checks
node scripts/release-evidence.mjs schedule --repo <owner/name> --fail-on overdue,gap,unknown   # read-only, needs GH_TOKEN
node scripts/ci-baseline.mjs --repo <owner/name> --logs 10 --out baseline.json   # read-only, needs GH_TOKEN
```
