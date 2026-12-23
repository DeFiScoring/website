## Unreleased — Trust page lists decided corrections and claims only what it can show (#820, #741)

- `/trust/` lists decided registry corrections from `GET /api/v1/corrections`, with links to the record before and after. A log that cannot be read is not shown as "none".
- With no health evidence for price feeds or scoring, the page says so. It no longer says scores are paused, because nothing on the site pauses them.
- The link from a corrected result to its replacement opens the asset page.
