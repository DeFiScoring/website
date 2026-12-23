## Unreleased — The trust page says only what it has evidence for (#820)

- When there is no health evidence for price feeds or scoring, the page now
  says it cannot confirm they are working. It no longer says that current
  scores are paused, which nothing had checked.
- A stopped or degraded feed is named, with the time it was last verified.
- Accepted corrections to asset records are listed with their dates, read from
  the public API. If the list cannot be read, the page says so.
- The page says that no incident history has been published yet.
- The link from a corrected result now opens the replacement's own page.
