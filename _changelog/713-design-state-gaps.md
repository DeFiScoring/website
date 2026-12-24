## Unreleased — #713 design prototype: missing states drawn, and every scroll area has a name (#713, #741)

- Every area that scrolls on the #713 prototype pages now has a name and a role
  for screen readers, and is a tab stop only while it has something to scroll.
  The shared page script takes the name from the table's caption or the nearest
  heading; a board's own name wins.
