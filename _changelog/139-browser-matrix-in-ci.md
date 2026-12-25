## Unreleased — Browser acceptance matrix runs in CI (#139)

- The 390px, 200% zoom, keyboard, deep-link, state and chart matrix now runs
  on Chromium in the browser job, on the default site and, for the research
  views, on the `research_entry` rehearsal copy. Any failure not listed as a
  linked known deviation fails the job, as does Chromium not running (#140).
- Measured locally: about 140 s for the default views and 90 s for the
  research views.
- The matrix also checks every view's layout at 320 px and 768 px wide: no sideways scroll, and no link, control or badge covering another.
