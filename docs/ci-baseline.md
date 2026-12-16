# Comparable CI runs

`node scripts/ci-baseline.mjs --repo DeFiScoring/website --logs 10 --out baseline.json`
reads Actions history without changing a workflow or deployment. Defaults: branch
`main`, all events, the latest 50 runs **per workflow** of `deploy.yml`, `tests.yml`,
`pages.yml` and `security-quality.yml`. Select PR runs with `--event pull_request`
and their head branch with `--branch <branch>`. `--limit` accepts 1–100 runs per
workflow; this is a bounded sample, not the repository's complete history.

Schema 2 retains per-workflow counts and adds comparable summary groups by
workflow, branch and event. The Markdown timing table uses those groups. Every
run row records workflow, branch, event, head SHA, run id, attempt and conclusion.
Successful, failed and cancelled runs have separate duration distributions;
cancellations never shorten the successful-run median or p90. Cancelled seconds
are also totalled separately. Skipped and unfinished runs do not enter durations.

First-attempt success uses the first attempt of each completed, non-skipped,
non-cancelled run. An attempt-2 success whose first attempt failed remains a
first-attempt failure. Unreadable first attempts make the rate unknown, and the
report lists their run ids. This is a rate over runs, not unique commits.

Each run records initial queue time separately. Execution is the union of its
jobs' running intervals, clipped to the run interval, so parallel jobs are not
counted twice. Skipped jobs, invalid timestamps and negative durations are
ignored. Waiting is the remaining elapsed time after execution; it includes
approval waits, gaps between jobs and Actions bookkeeping, rather than claiming
to measure approval time alone. Unreadable job lists give unknown timing.

`--logs N` samples the newest N failed **runs per workflow**, reading all failed
jobs in those runs. The report lists log requests, successful reads, unsampled
failed run ids and unreadable jobs with their run id and HTTP error. With logs
disabled (`--logs 0`), every failed run is explicitly unsampled. Run-list or
workflow-listing failures stop the command; unavailable jobs, logs or retry
history remain explicit gaps.

`node test/ci-baseline.mjs` exercises the report offline, including a 12 deploy +
4 Tests failure sample, expired logs, attempt-2 success, negative skipped-job
durations, parallel execution and the CLI's default workflow/PR selection.
