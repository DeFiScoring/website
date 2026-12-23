## Unreleased — Bridge exposure no longer depends on row order (#521)

- When two sources gave different values for one representation at the same time, the bridge total used whichever row came first. The representation is now `conflicting`, neither value is picked, and the total is marked partial.
- An observation without a value made a profile fail. It is now ignored.
- A negative supply is `unknown`. Two negative supplies used to read as reconciled.
- These profiles are research functions with no route, so no public answer changes.
