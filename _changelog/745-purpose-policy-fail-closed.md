## Unreleased — Wallet-feature purpose policy fails closed on malformed grants and inherited names (#745)

- A grant whose subject set is not a list, or a grants context that is not a
  list, is now denied with `no_authorization_decision`. Before this change,
  `decide()` threw an error.
- A purpose or action named `__proto__`, `constructor`, `toString` or
  `hasOwnProperty` is now `unknown_purpose` or `unknown_action`. It used to be
  reported as a disabled purpose. The audit record stores `unknown` in place
  of the name.
- The permitted-fields and retention table is frozen at every level, so a
  caller cannot add a field or lengthen retention at run time.
- The policy now decides every customer read on the `/v2` channels: REST key, AI
  tool, batch run and stored batch result. Without a recorded authorization the
  answer is 403 `purpose_denied`; when it cannot be decided, 503
  `purpose_unavailable`. Neither is charged.
- These channels are not deployed. Still open: a production store of
  authorizations, the site's own member pages, and the retention figures.
