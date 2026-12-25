## Unreleased — Design prototype: medium findings from the prompt 12 to 26 review fixed (#734, #713)

- All 55 medium findings from the review of the #713 boards are fixed, with the
  same faults found next to them while checking.
- A figure now reads the same wherever it is shown: on the phone, on the desktop,
  in the CSV and JSON files and in print. Missing values are empty or null, and
  a file never holds a value that the page withholds.
- Wallet W-1 is scored on what W-1 holds, not on the whole book. With 88% in one
  position, the scoring rule moves it from Fair to Poor.
- Sign-in keeps a draft with one account and one role. After a role change, the
  screen that is no longer allowed is not shown or promised.
- Submitted policies, corrections, reassignments and incident records keep their
  own times and are not rewritten by later changes.
- The research index can be sorted and has loading, partial and offline states.
- On the boards reviewed, keyboard focus moves to the result after an action.
- `test/prototype-713-states.cjs` runs 764 checks. The new
  `test/prototype-713-focus.cjs` checks focus, links, print and export files.
