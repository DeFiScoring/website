## Unreleased — Scheduled part of the feed monitor, off (#201)

- `worker/handlers/feed-monitor.js` decides which probes are due, keeps each
  source inside its daily request budget, stores results and reports each
  incident once when it opens and once when it closes.
- It is off, has no trigger and an empty probe list, so nothing changes today.
