## Unreleased — Master Register importer uses the real sheets and columns (#1299)

- The Master Register import contract is now version 2 (`tools/intel/contracts/master-register.v2.json`, replacing v1). Its six sheets and their id columns come from the live register's header rows, read by the owner's browser session on 2026-12-22. Version 1's names were assumed and matched no real sheet.
- Coverage Intelligence is not imported because it has no id column. Domain Intelligence is dropped because no such sheet exists. Column types and required columns are still assumed until a real export is checked. Refs #1089.
