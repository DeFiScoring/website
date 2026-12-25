## Unreleased — Risk ratings in the live asset index, and automated accessibility checks (#217)

**Accessibility checks.** Test tooling only.

- A new browser suite runs axe-core's WCAG 2.x A and AA rules on the public
  research pages and the methodology hub, at desktop and phone widths, in CI.
- Violations found today are recorded in a committed baseline. A new
  violation fails CI, and so does a fixed one until its count is lowered, so
  the recorded list can only shrink.
- The recorded finding is touch-target size on the rating citation's link
  and details control, on the asset index and the compare page.
- Links in the rating citation, "Rating details", "More" and "Compare" on the research pages are at least 24 px high, so they are easier to tap. The recorded touch-target findings are now zero.
- On tablets the asset index shows stacked rows and no longer scrolls sideways.
- On phones the "Unranked" label no longer covers the asset's name.

**Risk ratings in the live asset index.**

- `GET /api/v1/ratings` lists the published rating of every asset, each the same
  as on the asset's own page for that date.
- In live mode the asset index shows each asset's severity, band, date and
  model. The list can be filtered by band and status and sorted by severity.
  Live mode is still off (`DEFI_RESEARCH_LIVE`).
- An asset that was never rated says "Not rated". If the ratings cannot be
  read, the ranks stay and the page says that no rating is shown.
