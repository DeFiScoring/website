## Unreleased — Automated accessibility checks on the research pages (#217)

Test tooling only; no page, route or flag changes.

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
