## Unreleased — Account center: currency on return, data rights, team, notifications and company sign-in (#816)

Behind `pro_shell`, off. Synthetic data only. Nothing is sent, deleted or switched on.

- When you come back to a view saved in another currency, values show only
  with a rate dated within the last 24 hours. Otherwise they are withheld and
  the currency label stays as it was. They are never shown in USD under
  another label.
- Deletion receipts read the answer the existing `POST /api/account/delete`
  gives. Finished, kept under a retention rule, did not finish (207) and
  unavailable are separate states. A receipt lists what was removed and what
  was kept, until when and why. It links to the issue form. It never says a
  downloaded file was deleted.
- Team members are listed with their roles, removed and invited states, and
  seats. Only owners and admins see full email addresses.
- The assistant-written digest follows the AI permission. Withdrawing AI
  leaves the other notification channels as they were.
- Company sign-in shows a readiness checklist only. It is never switched on
  from here, and an owner who can sign in by email code is required as the
  recovery path.
- Consent routes for the server, off behind `consent_center`: a member can
  read, give and withdraw consent for sync, client sharing, AI and archiving.
  Each is separate. Giving one for a client book needs the owner role on that
  book, and withdrawing never does. Server permission for sync and archiving
  follows the member's own receipts on the next request.
- The workspace page shows a member's own permissions and lets them give or
  withdraw each one, with its receipt. The page reports what the server
  recorded. If that cannot be read, it says so instead of showing "off". The
  section stays hidden while `consent_center` is off.
