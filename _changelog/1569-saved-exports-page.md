## Unreleased — A page for saved exports (#1569, #234)

`/dashboard/exports/` lists the reports saved with an account. Each can be
downloaded again as PDF, CSV, JSON or HTML, rebuilt from its stored inputs and
compared, or deleted after a second question. A report whose rating was corrected
or replaced says so. A status that could not be checked is never shown as
current. Anyone can check a report's ID and hash without seeing its content.

The routes stay off until the owner sets how long reports are kept, and the page
is not linked from the dashboard yet.
