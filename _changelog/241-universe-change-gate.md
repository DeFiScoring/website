## Unreleased — Universe configuration gate and a fixture identity fix (#241, #237)

No route, table, migration, binding or flag changes. No source is enabled.

- A universe change (include, exclude or unrank a subject; switch a source on
  or off for one use) is decided by a pure gate. It needs the
  `universe.configure` permission, a reason and step-up, and refuses a change
  made against a stale version. Analysts and auditors can preview a change
  and cannot make one.
- A source cannot be switched on without a recorded licence basis, and the
  refusal names the missing field. A recorded basis is a record that a review
  took place, not a statement that a use is compliant.
- The sign-in test no longer uses the deployed admin address. It uses an
  address from a throwaway test key, and a check now fails if any test reuses
  an address or e-mail from the deployed configuration.
