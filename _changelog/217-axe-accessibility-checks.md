## Unreleased — Automated accessibility checks on the research pages (#217)

Test tooling only; no page, route or flag changes.

- A new browser suite runs axe-core's WCAG 2.x A and AA rules on the public
  research pages and the methodology hub, at desktop and phone widths, in CI.
- Violations found today are recorded in a committed baseline. A new
  violation fails CI, and so does a fixed one until its count is lowered, so
  the recorded list can only shrink.
- The recorded finding is touch-target size on the rating citation's link
  and details control, on the asset index and the compare page.

### Research pages read the served API when live mode is on

Live mode stays off, so visitors still see the labelled demo.

- With live mode on, the asset index, asset detail and rating record read the
  published `/api/v1` answers. Ranks, capitalizations and ratings are shown as
  served; nothing is computed in the browser.
- What the API does not serve yet (peers, comparison, the full timeline, the
  methodology change history) is reported as not served, and never filled from
  a demo fixture.
- An asset without a published rating says so, instead of "Not scored". A
  ranking that cannot be read whole is unavailable, never a shorter list.
- The asset index no longer scrolls sideways at tablet widths, and the asset
  page's dimension and evidence tables stack on phones.
