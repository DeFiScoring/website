# Research journey in Firefox and WebKitGTK, 2026-12-23 (#140, #139)

Run with `test/acceptance/webdriver-journey.mjs` against a local build with
`research_entry: true` and demo data. Linux x86-64, one run per engine.

| Build | Firefox 153.9.0 ESR | WebKitGTK 2.52.6 |
|---|---|---|
| `main` @ `266da9dd` | 36/37 | 36/37 |
| DeFiScoring/website#1387 @ `36345210` | 37/37 | 37/37 |
| DeFiScoring/website#1405 @ `46dfd2fd` | 37/37 | 37/37 |
| DeFiScoring/website#1412 @ `e18410d5` | 37/37 | 37/37 |

The one failure on `main` is the same in both engines: at 768 px the asset
index scrolls sideways (833 px of content in Firefox, 896 px in WebKitGTK).

Checked per engine: index, asset, compare, changelog, methodology and trust
pages at 320, 390, 768 and 1280 px and with 200% root text; Tab from the index
to an asset with visible focus, Enter, back; a sort in the address; and an
interrupted data source that recovers with Try again.

## What this does not show

- Safari, iOS, Android or any physical device. WebKitGTK shares Safari's
  engine, not the browser.
- Screen readers, switch access, real touch or browser zoom. 200% is root text
  size. Widths under 760 px are a frame in a desktop window.
- The signed-in pages, dialogs, chart alternatives and file downloads.
- The other browser suites, which use Playwright and still run in Chromium
  only. #140 asks for those in three engines in CI, so the entries in
  `test/acceptance/engine-skips.json` stay.

Firefox came from conda-forge (package checksum verified) and WebKitGTK from
Ubuntu's `webkit2gtk-driver` package.
