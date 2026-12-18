## Unreleased — Automated accessibility checks on the research pages (#217)

Test tooling only; no page, route or flag changes.

- A new browser suite runs axe-core's WCAG 2.x A and AA rules on the public
  research pages and the methodology hub, at desktop and phone widths, in CI.
- Violations found today are recorded in a committed baseline. A new
  violation fails CI, and so does a fixed one until its count is lowered, so
  the recorded list can only shrink.
- The recorded finding is touch-target size on the rating citation's link
  and details control, on the asset index and the compare page.
