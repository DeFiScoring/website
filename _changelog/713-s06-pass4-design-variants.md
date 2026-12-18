## Unreleased — Session 06 design variants for client books, developer, AI connection, review and integration prototypes (#713)

Design research only, on simulated data. Nothing in the product changes.

- Ten new prototype boards in `docs/design/issue-713/pass4/`, built into
  `prototype/713/pass4/`. The pages are noindex, bannered, out of the nav and
  never fetch anything.
  - Client books (#723): a book switch clears the draft, a viewer sees only their own
    book, and an approval names the book and revision.
  - Developer sandbox (#726): shows 200, 422, 429, 503 and superseded responses, and an
    unavailable value is never shown as 0.
  - AI connections (#727): a phone and the first desktop frame. They cover the grant
    preview, what data leaves, revocation and strict mode. They keep the plan quota,
    hosted AI tokens and provider costs separate. ChatGPT, Claude and local-agent
    compatibility are all marked unverified.
  - Report review and reconstruction (#734) and integration lifecycle (#737).
  - Portfolio imports on phone (#733): manual entry, CSV column mapping, row review
    with invalid units and overlaps isolated, confirm and undo. The file stays on
    the phone.
  - Shared loading, offline and retry states for the risk boards (#729–#733).
- Owner decisions of 18 Dec 2026 are applied:
  - A viewer sees only the book they were granted (D1). `pass2/AdvisorDesk` now
    matches: its viewer state lists Book North only. No other pass 1–3 board changed.
  - The AI connection activity section shows field counts (S06-2) and says each entry
    is kept for 90 days (S06-4). The matching MCP server change is proposed on #800,
    not made here.
  - Quota and token-budget placeholders stay until pricing is set (S06-1). Imported
    rows that can be undone count as "no irreversible write" (S06-3).
- The generator gains a `pass4` entry with no canvas, and a `reflow` flag so phone
  boards fit 320 px.
- `test/prototype-713-pass4.cjs` is a browser sweep outside `npm test`. It found
  0 failures in 558 renders and passed 166 acceptance invariants. This is
  emulation, not a test with people, devices or assistive technology.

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
