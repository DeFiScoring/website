## Unreleased — Fail closed on unreadable test runner and mismatched registrations (#1221)

Test infrastructure only (Refs #556): the manifest validator refuses an unreadable runner declaration and any main contract-index registration whose test file is missing or disagrees with the manifest. Four negative fixtures guard these cases; existing suites and workflow requirements are unchanged.
