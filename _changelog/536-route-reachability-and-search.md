## Unreleased — Every route is reachable or unlinked on purpose; index search contract tested (#536)

- `test/nav.mjs` now fails when a non-admin dashboard or research page is
  neither in the sidebar nor in a register that says why and which file links
  to it. The named file is checked for the link, and `docs/navigation-map.md`
  must have a row for the route.
- `test/research-index-a11y.cjs` checks the index search at 1280px and 390px.
  It runs by keyboard, announces the match count, never opens a match for
  the reader, and every result shows its type and identifier.
- Every research page now uses one breadcrumb. Its Research link brings back the
  index filters the reader left and the date of the page they are on.
- A date is no longer lost between an asset and the asset it wraps, a comparison
  and its assets, a rating record and the index, or an incident and its subject.
- A portfolio's underlying assets link to their asset pages at the portfolio's
  date, and a portfolio links to its own import page.
- New subject search in both layouts, and four more entries in the sidebar's
  Research group. Both stay hidden until `research_entry` is turned on. The
  search lists every holder of a shared ticker, never opens a result by itself,
  and never reports a failed read as "not found".
- New docs: `docs/navigation-map.md` (areas, route inventory, drill-down
  contract with measured steps, API gaps) and `docs/navigation-walkthrough.md`.
