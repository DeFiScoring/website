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
- No pass 1–3 board changed. The generator gains a `pass4` entry with no canvas,
  and a `reflow` flag so phone boards fit 320 px.
- `test/prototype-713-pass4.cjs` is a browser sweep outside `npm test`. It found
  0 failures in 558 renders and passed 164 acceptance invariants. This is
  emulation, not a test with people, devices or assistive technology.
