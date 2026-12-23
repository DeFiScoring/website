## Unreleased — Store client books, issued copies and recipient access (#779, #780, #781, #782)

Migration 0070 adds the tables for client report work. Nothing writes to them
while the client-book, issuance, sharing and consent switches are off, which is
the default. Personal reports stay on the member's device and use none of them.

The database itself refuses to change an issued copy, reopen withdrawn access or
edit approval history. Account export includes the member's report books, access,
consents and schedules. Account deletion removes them, with their archived files.
