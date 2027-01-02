## Unreleased — Model decisions name a role in the database too (#185)

- Migration 0078: the database refuses a model registry, change-control, gate, override or cutover row whose actor is not a role name, such as an email address. Triggers only; stored rows are not changed.
- Migration 0088: a model version registered with its author needs another person, not only another role, to review and to promote it, and becomes active in no other way. Who did each step is kept as an opaque reference outside the public records. Its validation record must name the recorded author, so the author cannot validate it under another name. Once the governance cutover (#526) is recorded, a new version must be registered with its author.
