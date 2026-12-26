## Unreleased — Model decisions name a role in the database too (#185)

- Migration 0078: the database refuses a model registry, change-control, gate, override or cutover row whose actor is not a role name, such as an email address. Triggers only; stored rows are not changed.
- Migration 0082 extends the rule to validation records (#527): their author and validator must be role names too.
