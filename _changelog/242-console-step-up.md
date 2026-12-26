## Unreleased — Confirm an admin change with a wallet signature (#242)

- A mistyped class in `STEP_UP_ENFORCE` now enforces every class. It used to enforce none.
- When step-up is enforced, changing an account's admin flag in the console asks for a wallet signature over a text that names the change. Cancelling or running out of time keeps the reason and the note.
- The signed text is written by the server from the change itself.
- Fixed: a step-up refusal closed the console as if the operator had lost access.
- Nothing changes in production: `STEP_UP_ENFORCE` and `STEP_UP_FRESHNESS_MS` stay unset.
- A request that changes admin access and also suspends the account is refused when a confirmation is required: the signature names one change.
- Role grants, changes and revocations and owner recovery are now also described by the server in the signed text.
  A summary sent by the page is no longer used for any action.
