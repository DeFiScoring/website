## Unreleased — Design prototype: missing states drawn, and every scroll area has a name (#1522, #713, #741)

- Every area that scrolls on the #713 prototype pages now has a name and a role
  for screen readers, and is a tab stop only while it has something to scroll.
  The shared page script takes the name from the table's caption or the nearest
  heading; a board's own name wins.
- The 57 register entries for prompts 01 to 11 now all record a way back and an
  empty, failure and recovery state, or say why one cannot occur. 44 states that
  no board showed are drawn, on 20 boards.
- After a switch to Book Ridge, the client workspace no longer shows Book
  North's report, health factor and data gaps under the new client's name.
- When the position page's inputs are stale, the scenario result is hidden until
  the reader asks for the dated one, which is labelled historical.
- The assistant connections page has the "Internal only" switch it described,
  and its "Cancel · issue nothing" button now appears in the preview.
- The desktop workspace's position buttons keep one name when selected and show
  a tick.
- `test/prototype-713-states.cjs` runs 134 checks of these states in CI.
