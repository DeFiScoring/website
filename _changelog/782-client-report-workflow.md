## Unreleased — Run a client report from book to correction (#779, #780, #781, #782)

New routes let an owner open a client book, add people with a role and an end
date, send a revision for review, share an issued copy by an expiring link and
correct or withdraw it. A Pro member can also schedule a recurring draft. Every
route is behind a switch that is off by default.

Fixes: a reviewer whose role changed no longer keeps the review inbox. The
recurring run no longer stops at the first 50 schedules. Two copies can no longer
each replace the other. A withdrawn copy keeps the link to its replacement.
