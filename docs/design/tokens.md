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
  `--tok-border`, `--tok-border-hi`, `--tok-text`, `--tok-text-dim`,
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
  sets the attribute for visitors yet; that waits for the palette approval below.
- **Forced colours**: every semantic token becomes `CanvasText`, so the label and the
  mark carry the meaning.

## Value collisions recorded for the owner

Today's dark palette uses one colour for different meanings. The names are now
separate, but these values are still shared, and the check fails on any new one:

- `severity-low` = `status-ok` = `direction-up` (`#2bd4a4`)
- `severity-elevated` = `status-warn` (`#facc15`)
- `severity-severe` = `status-bad` = `direction-down` (`#ff5d6c`)
- `status-neutral` = `direction-flat` (`#8b8b99`)

The light proposal shares no value between groups.

## Not migrated yet

The baseline is 1092 literals in 58 files (1331 at the start). Largest
remaining: `dashboard.css`, `landing.css` (component rules), `admin.css`
and inline styles in some scripts. A literal moves to a token only when the
token's role fits the property (a border takes a border token), not just
because the values are equal today: equal dark values can differ in light.
The heatmap in `charts-forms.js` keeps its continuous `hsl()` green-to-red scale. It is not
a Chart.js chart, its band cut-offs belong to #178 and its form to the chart
catalogue (#534), so it stays in the baseline until those decide it.

## Palette options

| Option | Dark | Light | Group collisions |
|---|---|---|---|
| A: current palette, names separated (in this change) | live values | proposal in `tokens.json` | four recorded (above) |
| B: A plus distinct dark values per group | new values for `status-ok`, `status-warn`, `status-bad`, `direction-*` | as A | none |
| C: the research report's slate/navy and teal direction | to be drawn | to be drawn | none by construction |

Each option must pass `node scripts/design-tokens.mjs contrast` before it is
offered. The brand hue is not chosen here.

## Approval

Status: **proposed**. The designated owner records the chosen option here as
"Approved by <role>, <date>, option <X>" and sets `palette_status` to `approved` in
`tokens.json`. Until then the light theme stays opt-in and the dark values are
unchanged except for the contrast fix above.

## Finding for #138

`docs/state-vocabulary.md` gives `empty` and `no-holdings` the same symbol (∅).
Their labels differ, so the states stay distinguishable without colour, but the
symbol alone does not. The check records the pair and fails on any new shared
symbol.
