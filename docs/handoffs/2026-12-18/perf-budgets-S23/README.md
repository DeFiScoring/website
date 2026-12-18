# Session DFS-20261218-S23: research layout shift and performance budgets (#537)

Branch `claude/sleepy-bohr-u3al0l`, from `main` @ `6e55342e`. Measurements and budget rules are in [docs/validation/perf-budgets.md](../../../validation/perf-budgets.md).

## Responsive and accessibility results

Run on the Node build (`node scripts/build-site.mjs`) with Chromium 158 headless. The screens are in `screens/`, taken at device scale 2.

| Check | Index | Asset detail | Comparison |
|---|---|---|---|
| Horizontal overflow at 320px, complete and unavailable | 0 px | 0 px | 0 px |
| Horizontal overflow at 390px, complete and unavailable | 0 px | 0 px | 0 px |
| Horizontal overflow at 1280px, complete and unavailable | 0 px | 0 px | 0 px |
| Horizontal overflow at 200% zoom (1280px at 640 CSS px) | 0 px | 0 px | 0 px |
| Status strip when unavailable | hidden, 0 px (was an empty 26 px box) | – | – |
| Keyboard: Tab reaches the filter form's Apply at 390px | yes | – | – |

The existing browser suites all pass on this change:

| Suite | Result |
|---|---|
| `research-index-a11y` | 143/143 |
| `research-asset-a11y` | 183/183 |
| `research-compare-a11y` | 138/138 |
| `saved-views-a11y` | 126/126 |
| `research-export-a11y` | 45/45 |
| `registry-record-a11y` | 58/58 |
| `asset-watchlist-a11y` | 112/112 |
| `research-rating-a11y` | 117/117 |
| `access-state-a11y` | 69/69 |
| `research-journey-a11y`, flag-on copy | 63/63 |
| `research-journey-a11y`, flag-off control | pass |

Several of these suites cover keyboard order, 390px and 200% zoom. `perf-baseline` passes 34/34 in check mode.

## Not covered here

- Screen reader output was not tested with a real assistive technology. The announcements are unchanged: `DefiState.announce` still runs after load.
- No phone hardware or throttled profile was used. See "Still open" in perf-budgets.md.
