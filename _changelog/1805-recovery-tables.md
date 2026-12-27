## Unreleased — The recovery classes name the tables that exist (#1805, #531)

- `recovery-classes.json` listed the table names of the synthetic rehearsal fixture; six of them exist in no migration. It now also gives every one of the 185 real tables exactly one class, and a test compares the list with the migrations.
- Two foreign keys cross from one restore group to another. Each is named with a rule for the order of the restore.
- The assignment is a proposal. Classes, groups and recovery targets are unchanged.
