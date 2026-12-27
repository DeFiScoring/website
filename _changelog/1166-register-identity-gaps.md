## Unreleased — Engineering intelligence: register, identity, rights and backup gaps closed (#1166, #1089, #1087, #1088, #1090, #1091, #1092)

- **Wrong merges stay undone.** After a reviewer splits two records, or rules them distinct, a merge through a third record can no longer join them again. A split must name its evidence, and the log refuses a history that the rules would not have allowed.
- **Register ids are taken as written.** An id with spaces around it is refused and reported instead of trimmed. A broken row still counts when two rows share an id. Headings in any script are kept as columns. A row that returns to its earlier text is a new revision.
- **More secrets refused in an export.** Model provider keys, temporary cloud keys and signed web tokens now refuse the whole snapshot.
- **A whole register is one save.** The event log takes about 4,700 events at once, and the knowledge store can link a verified export.
- **Rights.** A revoked licence cannot come back under another spelling, a date that does not exist is refused, and only an explicit yes from the authorizer counts.
- **Schema version 6** (internal database, not deployed): append-only rows cannot be replaced, rows cannot be without an id, and a proposer cannot approve under another spelling of their name.
- **Backups.** A source that is broken or was written to during the backup is refused. A restore refuses the live intelligence resources, refuses a bundle whose SQL is anything but its own tables, and leaves no database behind when a bucket fails.
