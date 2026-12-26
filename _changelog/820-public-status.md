## Unreleased — Scores pause when a feed stops (#820)

Off by default. It needs `PUBLIC_STATUS_ENABLED = "true"`.

- New public read `GET /api/v1/status` says whether price feeds, chain reads
  and scoring are working, and when each was last verified. A part with no
  evidence is listed as unknown. Until the feed monitor runs, only scoring can
  have evidence.
- The trust page shows it.
- While price feeds or scoring are stopped, badges, share cards and share pages
  say "Paused" with the date of the last score, and show no number.
- While price feeds are stopped, the dashboard and the score page do the same.
  The score API answers gain `current_score_hold`.
