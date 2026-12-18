## Unreleased — Every route is reachable or unlinked on purpose; index search contract tested (#536)

- `test/nav.mjs` now fails when a non-admin dashboard or research page is
  neither in the sidebar nor in a register that says why and which file links
  to it. The named file is checked for the link. Four routes are reached
  only by a direct link today: the states gallery, portfolio import, and
  the reviewer incident and report pages. They are listed as known gaps for
  the #536 navigation map.
- `test/research-index-a11y.cjs` checks the index search at 1280px and 390px.
  It runs by keyboard, announces the match count, never opens a match for
  the reader, and every result shows its type and identifier.
