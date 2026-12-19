## Unreleased — One design-token source with separate severity, status, alert and direction colours (#533)

- `docs/design/tokens.json` generates `assets/css/tokens.css`, which `landing.css`
  and `dashboard.css` import first. The `--ds-*` and `--defi-*` colour and font
  names are now aliases of `--tok-*` tokens.
- Risk severity, data status, alert state and direction of change each have their
  own tokens. The research severity bands, state blocks and badges use them.
- Charts drawn through `assets/js/charts.js` read their colours and font from the
  tokens when they draw.
- The dark palette is unchanged except muted text (`#7a7a8c` to `#808092`), which
  was below 4.5:1 on cards. A proposed light theme applies only with
  `data-theme="light"` on `<html>`, and in print, until the owner approves a palette.
- `scripts/design-tokens.mjs` checks contrast for every pair used together and
  ratchets colour, font and numeric literals against a committed baseline: 1149,
  down from 1331.
