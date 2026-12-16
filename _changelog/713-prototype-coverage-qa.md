## Unreleased — #713 prototype: coverage register, reflow fixes and emulated accessibility audit (#713, #716–#742)

- `scripts/prototype-713-coverage.mjs` builds `docs/design/issue-713/coverage.json`
  from the coverage boards: 203 entries, each owned by exactly one design issue
  (`docs/design/issue-713/issue-map.json`), with every phone and desktop frame
  resolved. `test/prototype-713.mjs` fails when the register is stale, an entry
  has two owners, or a frame does not exist.
- The prototype reflows at 320 px: phone frames fit the viewport, wide desktop
  boards scroll inside a focusable stage, and the review banner no longer covers
  focused controls on small screens.
- `test/prototype-713-a11y.cjs` is an emulated browser audit (320–1440 px and
  200% zoom: overflow, names, focus order, scenarios, reduced motion). It wrote
  `docs/design/issue-713/qa/emulation.{json,md}`. This is emulation only: physical
  devices, screen readers and participant studies remain owner/participant tasks.
- The claims register no longer reads object-literal keys such as `clients:` as
  customer counts, and registers the prototype's descriptive copy.
- The claims register's probability class skips negated sentences ("does not
  state a probability of default"), including a negation wrapped from the line
  before, as its own rule says ("allowed only in a negation"). The sentence
  asserted is still a failure.
