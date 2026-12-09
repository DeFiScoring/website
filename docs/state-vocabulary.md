# Data-state vocabulary

Issue #138 · parent #108 · wire contract #119 (state names are provisional until it lands)

A risk figure that is missing has to say *why* it is missing. A provider
outage read as a confirmed zero, or as a risk event, is the failure this
vocabulary exists to prevent. Every card, table cell and chart that can fail to
show a number explains itself with one of the states below, through one helper:
`assets/js/state.js` (`window.DefiStatus`), styled by `assets/css/states.css`.

All states are visible on the gallery page `/dashboard/states-gallery/`
(noindex, not in the sidebar or the sitemap).

## Rules

1. **Never invent a figure.** A state marked "no" under *Figures* replaces the
   number entirely. Use `DefiStatus.figure(value, state, fmt)` wherever a number
   is written: for those states it returns the label, never `0`, `$0` or a score.
2. **Say what, since when, and what still holds.** A degraded block names what
   is missing (`missing`), the time it went missing or the data dates from
   (`since`), and what the reader can still rely on (`rely`). Add a next step
   (`action`) when one exists.
3. **Never colour alone.** Each state has a text label and a symbol. Colour
   only reinforces them.
4. **One live region per view.** Status changes are spoken through a single
   polite `role="status"` region per view (`DefiStatus.announce`), created on
   first use. Loading regions carry `aria-busy="true"` until they resolve
   (`DefiStatus.render` sets and clears it).
5. **`.defi-empty` means empty.** The legacy placeholder class stays only for
   the `empty` meaning; every other meaning moves to a state-block as pages
   adopt it.
6. **Times are UTC.** `since` renders as `YYYY-MM-DD HH:MM UTC` with a
   machine-readable `<time datetime>`.

## States

The table is checked against `STATES` in `assets/js/state.js` by
`test/states.mjs`: a state added in one place and not the other fails the build.

| State | Label | Symbol | Tone | Figures | Announce | Meaning |
|---|---|---|---|---|---|---|
| `loading` | Loading | ◌ | neutral | no | none | A request is in flight. The region is `aria-busy`; no stale rows stay visible. |
| `empty` | Nothing to show | ∅ | neutral | no | none | Nothing exists here by definition (no alerts yet, no saved views). |
| `observed-zero` | Observed zero | 0 | neutral | yes | polite | Every source answered and the answer was zero. The only state that may print 0. |
| `no-holdings` | No holdings | ∅ | neutral | yes | polite | A wallet scan completed on every chain and found no balances. |
| `unpriced` | Unpriced | ? | warn | no | polite | The quantity is known, no price source answered. Listed by quantity, excluded from totals, never counted as $0. |
| `stale` | Stale | ⏱ | warn | yes | polite | The figure is older than its freshness budget (budgets: #109). Shown with its as-of. |
| `partial` | Partial | ◐ | warn | yes | polite | Some sources or chains did not answer. Figures cover only those that did, with a count ("2 of 5 chains unavailable"). |
| `unavailable` | Unavailable | ✕ | bad | no | polite | The source failed. Not a zero, not a risk event. |
| `insufficient` | Rating withheld | ⊘ | warn | no | polite | Not enough evidence to rate; the score is withheld rather than guessed. |
| `withheld` | Withheld by review | ⏸ | warn | no | polite | A reviewer paused this rating while evidence is checked. |
| `demo` | Demo data | ◇ | info | yes | none | Fixed example figures (a dated fixture), not live data. |
| `error` | Something went wrong | ! | bad | no | polite | Our fault: a rendering or internal failure, not the source's. |
| `signed-out` | Sign in to see this | → | neutral | no | none | The view belongs to an account. |
| `tier-limited` | Plan limit | ↑ | neutral | no | none | The reader's plan does not include this view. |

## Mapping from today's fields

Until #119 puts a status on the wire, `DefiStatus.fromScan(portfolio)` and
`DefiStatus.fromScore(score)` derive the state from current responses:

| Response | State |
|---|---|
| No chain summaries at all | `unavailable` |
| Every chain has `error` or a non-empty `errors[]` | `unavailable` ("All N chains unavailable") |
| Some chains failed | `partial` ("F of N chains unavailable") |
| All chains answered, no positions | `no-holdings` |
| Score answer with `scored: false` or `score: null` | `insufficient` |
| No score answer | `unavailable` |

`DefiStatus.freshness(asOf, now, budgetMs)` returns `stale` past a budget the
caller supplies; it holds no thresholds of its own.

## API

```js
DefiStatus.render(el, "partial", {
  title: "Portfolio value",
  missing: "2 of 5 chains unavailable",
  since: "2026-12-01T09:00:00Z",
  rely: "Balances on Ethereum, Base and Polygon are current.",
  action: { label: "Retry the scan", href: "#retry" },
});
cell.innerHTML = DefiStatus.badge("unpriced");
el.textContent = DefiStatus.figure(value, state, fmtUsd);
```

## Tests

- `test/states.mjs` (in `npm test`): vocabulary matches this document, figure
  guard, the four scan fixtures, escaping.
- `test/states-a11y.cjs` (browser job): the gallery at 390px and 1280px, no
  horizontal scroll, each state labelled in text, one live region, `aria-busy`
  true then false, and no `$0` or score digits in the unavailable scenario.
