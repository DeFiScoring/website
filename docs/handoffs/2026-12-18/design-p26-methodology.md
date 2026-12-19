# P26 methodology board and recovery states · DFS-20261218-S16 · #741

Research prototype on simulated data. Nothing here was tested with people,
devices or assistive technology, and nothing here is backend behaviour.

## Scope

Taken on #741: the design gap S38 left open (U197, prompt 4 in
`docs/validation/route-coverage/prompts.md`), and `?scenario=` links for the
global recovery states on `T26Phone`. The route walk (S38, #1045), `/trust/`
implementation (#820, #541) and #905's register and audit are not part of it.

## Boards and states

| Board | Checks | States (`?scenario=`) | Widths |
|---|---|---|---|
| `pass3/T26Methods` (new) | U197 | index, card, legacy, draft, retired, notscored, missing, loading, offline, error | 390, 320, 1440, 1440 at 200% |
| `pass3/T26Phone` | U026, U195–U203 | offline, nf (404), forbidden (403), quota, degraded, ok (recovered), report, pol | 390, 320 |

`T26Methods` is one board that reflows. Below 900 px the index and the card are
separate views, with "All models" to go back. From 900 px they sit side by
side. On the canvas it is drawn at 390.

## State table · T26Methods

| State | What shows | Recovery |
|---|---|---|
| Index | Models grouped by kind, with version, effective date and state | Open a card |
| Card | Question, scale and direction, inputs, exclusions, abstention, formula with text, changes | All models |
| Draft | Rating withheld, reason `class_model_not_ready`, no effective date | Change history |
| Retired | Dated, labelled retired, stored results readable | Open the replacement |
| Not scored | No model, listed as excluded exposure, never dropped from a total | — |
| Missing card | No card at the address, nothing invented | Open the index, report a broken link |
| Loading | Placeholders, no numbers | — |
| Offline | Saved index dated 12:00:18 UTC | Try again (second try recovers) |
| Error | Nothing in place of versions | Try again, service status |

## Results (headless Chromium emulation)

`node test/prototype-713-t26.cjs`: 38/38. Every scenario of both boards
renders with no script error, no document overflow and nothing outside the
board at 390, 320, 320 with a wide fallback font and, for T26Methods, 1440
and 1440 at 200%. Every control is named. Tab reaches each stop with a 2 px
outline, and targets are at least 44 px high. The test also walks the U197
and recovery journeys. At 320 the fixed-width T26Phone uses #905's phone
reflow rule, injected by the test; T26Methods reflows on its own.

Screenshots: `docs/design/issue-713/qa/s16/T26Methods-*` and `T26Phone-*`.

## Open

- Opening a card should move focus to its heading and change the address
  (D6). The prototype renderer can do neither.
- The real hub lists 8 asset-class rows; the board shows 3 and says so.
  Effective dates for the legacy scores are not recorded on their cards, so
  the board says that rather than inventing them.
- `/trust/` still lacks incident history (U196) and dated corrections (U203)
  in the built site (#820), and nothing links to it (#541).
