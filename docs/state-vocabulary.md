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
   The result of an action (saved, removed, not saved) is not a data state. On
   a dashboard page it goes through the one message box,
   `DefiToast(message, kind)` in `assets/js/toast.js`: a success is a status, a
   failure an alert. `DefiToast.whyNot` says in words why a change was not made
   and keeps the code in the console. What is wrong with a field stands beside
   that field.
5. **`.defi-empty` means empty.** The legacy placeholder class stays only for
   the `empty` meaning; every other meaning moves to a state-block as pages
   adopt it. A dashboard page without a wallet to describe carries
   `_includes/dashboard/signed-out.html` in that box. `assets/js/session-gate.js`
   shows one part of it: checking, signed out, signed in without a wallet, or
   the check failed. A failed check is never worded as "not signed in".
6. **Times are UTC.** `since` renders as `YYYY-MM-DD HH:MM UTC` with a
   machine-readable `<time datetime>`.

## States

The table is checked against `STATES` in `assets/js/state.js` by
`test/states.mjs`: a state added in one place and not the other fails the build.

| State | Label | Symbol | Tone | Figures | Usable | Announce | Meaning |
|---|---|---|---|---|---|---|---|
| `loading` | Loading | ◌ | neutral | no | no | none | A request is in flight. The region is `aria-busy`; no stale rows stay visible. |
| `empty` | Nothing to show | ∅ | neutral | no | no | none | Nothing exists here by definition (no alerts yet, no saved views). |
| `observed_zero` | Observed zero | 0 | neutral | yes | yes | polite | Every source answered and the answer was zero. The only state that may print 0. |
| `no-holdings` | No holdings | ∅ | neutral | yes | yes | polite | A wallet scan completed on every chain and found no balances. |
| `unpriced` | Unpriced | ? | warn | no | no | polite | The quantity is known, no price source answered. Listed by quantity, excluded from totals, never counted as $0. |
| `stale` | Stale | ⏱ | warn | yes | yes | polite | The figure is older than its freshness budget (budgets: #109). Shown with its as-of. |
| `partial` | Partial | ◐ | warn | yes | yes | polite | Some sources or chains did not answer. Figures cover only those that did, with a count ("2 of 5 chains unavailable"). |
| `unavailable` | Unavailable | ✕ | bad | no | no | polite | The source failed. Not a zero, not a risk event. |
| `insufficient` | Rating withheld | ⊘ | warn | no | no | polite | Not enough evidence to rate; the score is withheld rather than guessed. |
| `withheld` | Withheld by review | ⏸ | warn | no | no | polite | A reviewer paused this rating while evidence is checked. |
| `demo` | Demo data | ◇ | info | yes | no | none | Fixed example figures (a dated fixture), not live data. Shown with the demo label; never added to a real total or score. |
| `conflicting` | Sources disagree | ≠ | warn | no | no | polite | Sources disagree beyond tolerance. Both values are kept and shown with their sources; no single figure stands for them. The consuming rule treats it as `partial` or `insufficient` (#119). |
| `error` | Something went wrong | ! | bad | no | no | polite | Our fault: a rendering or internal failure, not the source's. |
| `signed-out` | Sign in to see this | → | neutral | no | no | none | The view belongs to an account. |
| `tier-limited` | Plan limit | ↑ | neutral | no | no | none | The reader's plan does not include this view. |

## Alignment with the data-status contract (#119)

The data words come from the #119 contract (`docs/data-status.md`,
`worker/lib/data-status.js`, `status_version: "1"`) and use its spelling,
underscores included. Each is a state here under the same name, except
`observed`, which needs no state: the figure is shown.
`DefiStatus.fromStatus(status | valueObject)` maps a wire status to the state to display;
a word outside the contract reads as `error`, never as a figure.

Two flags answer two different questions:

- **Figures**: may a labelled number be *displayed* in this state?
- **Usable**: may it be *added* into a real total, share or score? This is the
  contract's `USABLE` list (`observed`, `observed_zero`, `stale`, `partial`),
  exposed as `DefiStatus.isUsable(state)`.

So `demo` shows its example figures, watermarked, but they are never usable.
`conflicting` is not usable on its own; the consuming rule decides whether it
counts as `partial` or `insufficient`. The display-only states (`loading`,
`empty`, `no-holdings`, `withheld`, `error`, `signed-out`, `tier-limited`)
never appear on the wire. `test/states.mjs` pins `DATA_STATUSES` and `USABLE`
to the worker module.

## Mapping from today's fields

Until #119 puts a status on the wire, `DefiStatus.fromScan(portfolio)` and
`DefiStatus.fromScore(score)` derive the state from current responses:

| Response | State |
|---|---|
| No chain summaries at all | `unavailable` |
| Every chain has `error` or a non-empty `errors[]`, and nothing was found | `unavailable` ("All N chains unavailable") |
| Every chain has one, but tokens were found (a chain can answer for its native coin only) | `partial` ("No chain could be read in full") |
| Some chains failed | `partial` ("F of N chains unavailable") |
| All chains answered, no positions | `no-holdings` |
| Score answer with `scored: false` or `score: null` | `insufficient` |
| No score answer | `unavailable` |

A token left out as likely spam is not a state: it was read, and it is left out
on purpose. The portfolio page says how many there are and that they are not in
the total (`hiddenTokenCount`). A chain with no count is named and never shown
as 0.

`DefiStatus.freshness(asOf, now, budgetMs)` returns `stale` past a budget the
caller supplies; it holds no thresholds of its own.

## Pillars of a wallet score

A pillar that is not a reading is held at a neutral 50. There are two reasons
for it, and they never share a word (`SOURCES` in `assets/js/score-bands.js`):

- **no activity found** (∅): every read for the pillar answered, and the wallet
  has nothing there.
- **could not be read, estimated** (◔): a read for the pillar failed or got no
  answer. The response names those reads in `inputs_failed` and `inputs_unread`.

When a page does not know whether the read worked, the second one applies. It
also applies to a debt whose collateral or prices could not be read: the engine
counts that pillar as read, but without a health factor its 50 is no reading, so
the page leaves its weight out of the live data.

A pillar for which only some of the sources answered keeps its value and its
weight.

A score that was made without some of its reads says so once, beside the number:
"Incomplete.", what could not be read, and "Try again" (`incompleteHtml` in
`assets/js/score-credential.js`, the same line on My Score, the Overview and the
public score). The pillars keep their own notes.

A wallet without a score has no pillar values either. Each pillar then reads
"Not scored" with what was found, never the neutral 50 or a reading, and the line
under the headline says why there is no score.

The breakdown of a pillar names only what the pillar reads. That list is
`PILLAR_INPUTS` in `worker/lib/score.js`.

### The public score of any address

`/dashboard/score/?wallet=0x…` (`assets/js/score-lookup.js`) shows a stranger's
score to a reader who may have no account, so it says less than the reader's own
page. A pillar has its value, weight and state, and a pillar that is a reading
says "Read from live data." or "Partly read" instead of the engine's sentence,
which quotes balances, positions and health factors. When there is no score to show:

| What happened | What the page says | Try again |
|---|---|---|
| no transaction, balance, position or vote found | no score yet, no on-chain activity was found | no |
| no source answered | score unavailable, not a zero | yes |
| more than 30 reads a minute from one network, or 10 for one address | too many checks, try again in a minute | yes |
| the service failed or could not be reached | could not be read just now; says nothing about the wallet | yes |
| a price feed has stopped | current scores are paused, and since when | no |
| the address is refused | we cannot show a score for this address | no |
| not an address | next to the field, and nothing is requested | |

## API

Where a state replaces the content, use `render` or `block`. `line` is for a
notice above a page's main content. Its label and `detail` are always in view;
`more` and `rely` open under them ("Details"). What a reader must know to read
the page correctly goes in `detail`, never only in `more`.

```js
DefiStatus.render(el, "partial", {
  title: "Portfolio value",
  missing: "2 of 5 chains unavailable",
  since: "2026-12-01T09:00:00Z",
  rely: "Balances on Ethereum, Base and Polygon are current.",
  action: { label: "Retry the scan", href: "#retry" },
});
notices.innerHTML = DefiStatus.line("demo", {
  detail: "Invented assets and figures, not market data.",
  more: "This is a sample data set dated 2026-12-01.",
});
cell.innerHTML = DefiStatus.badge("unpriced");
el.textContent = DefiStatus.figure(value, state, fmtUsd);
```

`line` is one line that opens. Its styles are in `assets/css/research.css`: only
the research pages use it, and every other page would carry them for nothing.

`action` is a link (`href`) or, when a page script does the work, a button that
carries a data attribute: `{ label: "Try again", attr: "data-rwa-refresh" }`.
Add `primary: true` when it is the main thing to do on the page. The words for
the account action are always "Sign in".

## Tests

- `test/states.mjs` (in `npm test`): vocabulary matches this document, figure
  guard, the four scan fixtures, escaping.
- `test/states-a11y.cjs` (browser job): the gallery at 390px and 1280px, no
  horizontal scroll, each state labelled in text, one live region, `aria-busy`
  true then false, and no `$0` or score digits in the unavailable scenario.
