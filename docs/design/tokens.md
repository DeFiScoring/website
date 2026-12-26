# Design tokens (#533)

`docs/design/tokens.json` is the one place a colour, a font family or the numeric
figure style is declared. `node scripts/design-tokens.mjs build` writes
`assets/css/tokens.css` from it; `landing.css` and `dashboard.css` import that
file first, so both layouts load it without a layout change.

| Command | What it does |
|---|---|
| `node scripts/design-tokens.mjs build` | Regenerate `assets/css/tokens.css`. |
| `node scripts/design-tokens.mjs check` | Fail if the CSS is stale. |
| `node scripts/design-tokens.mjs contrast` | WCAG 2.2 contrast for every token pair used together, both themes. Fails below AA (text 4.5:1, non-text 3:1). A computed check, not a conformance claim. |
| `node scripts/design-tokens.mjs literals` | Colour, `font-family` and `font-variant-numeric` literals outside the token file, against `test/fixtures/color-literal-baseline.json`. Fails when a file gains one. |
| `node scripts/design-tokens.mjs literals --shrink` | Lower the baseline after removing literals. It never raises a count. |

Tests: `test/design-tokens.mjs` (node) and `test/design-tokens-browser.cjs`
(computed values in a real page, both themes). Neither is in `npm test` yet: the
runner and the workflows belong to S03 and the entries are requested on #200.

## Names

- Base: `--tok-bg`, `--tok-bg-1`, `--tok-bg-2`, `--tok-surface`, `--tok-surface-2`,
  `--tok-border`, `--tok-border-hi`, `--tok-border-control` (the edge of a form
  field, at least 3:1), `--tok-text`, `--tok-text-dim`,
  `--tok-text-muted`, `--tok-hairline` (not for text), `--tok-accent`, `--tok-accent-2`,
  `--tok-gold`, `--tok-green` and three `*-soft` washes.
- Type: `--tok-font-sans`, `--tok-font-mono`, `--tok-numeric` (`tabular-nums`).
  Decimals and units follow the quantity contract (#174,
  `worker/lib/quantity.js`); tokens do not restate them.
- Chart: `--tok-chart-text`, `-dim`, `-grid`, `-line`, `-area-top`, `-area-bottom`,
  `-target`, `-actual`, `-separator`, `-series-1` to `-series-6`. `assets/js/charts.js`
  reads them when it draws, so a chart drawn after a theme change uses that theme.
- Four semantic groups. No token belongs to two groups, and a group token is always
  a value, never a reference to another token:

| Group | Tokens | Labels and marks come from |
|---|---|---|
| Risk severity | `--tok-severity-{low,moderate,elevated,high,severe}` | `worker/lib/quantity.js` labels; `BAND_MARK` in `assets/js/research-*.js` |
| Data status | `--tok-status-{neutral,info,warn,bad,ok}` | the tone column of `docs/state-vocabulary.md`; each state has its own label and symbol |
| Alert state | `--tok-alert-{armed,breached,cleared}` | `worker/lib/alert-state.js` `STATE` |
| Direction | `--tok-direction-{up,down,flat}` | ↑ ↓ → with "Up", "Down", "No change". Direction is not a judgement. |

Legacy `--ds-*` and `--defi-*` colour and font names are aliases declared in
`tokens.css` during migration (list: `aliases` in the JSON). New code uses
`--tok-*`. `admin.css` still declares its own `--ds-*` values for the admin
pages; it is in the literal baseline and moves in its own change.

## Themes

- **Dark** is the default and keeps the live values, with one change:
  `--tok-text-muted` moves from `#7a7a8c` to `#808092`, because the old value was
  4.43:1 on the card surface (below 4.5:1).
- **Light** applies only when the root element carries `data-theme="light"`, and in
  print. Set it on `<html>`: the legacy aliases resolve on the root element. Nothing
  sets the attribute for visitors yet; switching it on is a separate decision.
- **Forced colours**: every semantic token becomes `CanvasText`, so the label and the
  mark carry the meaning.

## One colour, one meaning

No colour is shared between severity, data status, alert state and direction, in
either theme. The check fails on any new shared value. Until palette B, four dark
values were shared: low risk, answered and up were one green, for example.

A score band and an audit finding's severity are risk readings, so they use
`--tok-severity-*`. The legacy names `--defi-good`, `--defi-warn` and `--defi-bad`
are data status.

## Not migrated yet

The baseline is 897 literals in 53 files (1331 at the start). Largest
remaining: `dashboard.css`, `landing.css` (component rules), `admin.css`
and inline styles in some scripts. A literal moves to a token only when the
token's role fits the property (a border takes a border token), not just
because the values are equal today: equal dark values can differ in light.
The heatmap in `charts-forms.js` keeps its continuous `hsl()` green-to-red scale for rated
holdings; an unrated one uses surface and text tokens. The scale is not
a Chart.js chart, its band cut-offs belong to #178 and its form to the chart
catalogue (#534), so it stays in the baseline until those decide it.

## Palette options

| Option | Dark | Light | Group collisions |
|---|---|---|---|
| A: the earlier palette, names separated | values before palette B | in `tokens.json` | four |
| **B: A plus distinct dark values per group (chosen)** | six new values, listed below | as A | none |
| C: the research report's slate/navy and teal direction | not drawn | not drawn | not known |

| Dark token | A | B |
|---|---|---|
| `status-ok` | `#2bd4a4` | `#5eead4` |
| `status-warn` | `#facc15` | `#fde68a` |
| `status-bad` | `#ff5d6c` | `#ff8fa3` |
| `direction-up` | `#2bd4a4` | `#22d3ee` |
| `direction-down` | `#ff5d6c` | `#e879f9` |
| `direction-flat` | `#8b8b99` | `#a1a1aa` |

Each option must pass `node scripts/design-tokens.mjs contrast` before it is
offered. The brand hue is not chosen here.

## Approval

Approved by the designated owner, 2026-12-23, option B.

The approval covers the dark values above and the light values in `tokens.json`. It
does not switch the light theme on for visitors. Colour-blind readers have not
tested the palette; every status and band also has a label and a mark.

## Finding for #138

`docs/state-vocabulary.md` gives `empty` and `no-holdings` the same symbol (∅).
Their labels differ, so the states stay distinguishable without colour, but the
symbol alone does not. The check records the pair and fails on any new shared
symbol.
