## Unreleased — Run a client report from book to correction (#1478)

New routes let an owner open a client book, add people with a role and an end
date, send a revision for review, share an issued copy by an expiring link and
correct or withdraw it. A Pro member can also schedule a recurring draft. Every
route is behind a switch that is off by default.

Fixes: a reviewer whose role changed no longer keeps the review inbox. The
recurring run no longer stops at the first 50 schedules. Two copies can no longer
each replace the other. A withdrawn copy keeps the link to its replacement.

Issuing a copy is now safe to run from a queue: one delivery works on a job at a
time, crashed attempts count toward the limit, and a withdrawal also removes the
file already stored. Reading and writing the real private bucket works; it did
not before. No queue, bucket, key or renderer is connected.

Consent, role, plan and approval are now checked after signing, right before a
copy is released. Before, one withdrawn while the copy was being signed still let
it out. A recipient link is checked again once its file has been read.

The whole path, from book to withdrawn copy, is also tested in Cloudflare's own
runtime with a local database, bucket and queue, including a runtime that stops
halfway.
