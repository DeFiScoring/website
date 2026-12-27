## Unreleased — An approval follows the exact report and the person who gave it (#1770, #779, #780, #781)

- A new version of a client report ends the approval of the one it replaces, also when that approval is given at the same moment. If the report named as replaced is not in the client's list, nothing starts and the page says so.
- Whoever wrote a report or sent it for approval cannot approve it, whatever role they hold later. Copies are not made from such an approval, and the report is not in their inbox.
- `POST /api/v2/reports/{id}/approve` needs `expected_version` and `revision_digest`, as the review page already sent them.
- A refused or failed issue request can be sent again with the same button. The page says what was refused, as a warning.
- The end date of a recipient link is read in one way before the 90-day limit is checked.
- A report made from an earlier one proposes to replace that one.

The client-report switches stay off.
